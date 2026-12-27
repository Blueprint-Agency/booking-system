FROM node:22-alpine AS runtime
WORKDIR /app
COPY package.json package-lock.json ./
# Install ALL deps (incl. tsx + drizzle-kit) so the server runs via tsx
# and db:migrate / db:seed can run on deploy. NODE_ENV is set after install
# so npm ci doesn't skip devDependencies. npm's download cache goes in the same
# step, or it would ship in the image.
RUN npm ci --include=dev --no-audit --no-fund && rm -rf /root/.npm
ENV NODE_ENV=production
COPY drizzle.config.ts tsconfig.json ./
COPY src ./src
# Load the app once, so tsx's compiled copies of the sources (/tmp/tsx-0) ship
# in the image. Without them every new container compiles ~1,000 files before it
# answers: the smoke test and then the live server, on the VPS, on every deploy.
# Nothing connects anywhere: the environment is the test run's, which names no
# database. tsx drops the copies when they are about a week old and compiles
# again, as it did before. It writes them in the background, hence the wait
# before the exit, which would otherwise cut the last ones short.
RUN node --import tsx --import ./src/test/environment.ts \
      -e "Promise.all([import('./src/app.ts'), import('./src/jobs/index.ts')]).then(() => setTimeout(() => process.exit(0), 2000))"
EXPOSE 4000
# tsx as a loader, not its `tsx` command: the command runs the server in a
# second Node process, which costs start time and memory. The server handles
# SIGTERM itself (src/server.ts).
CMD ["node", "--import", "tsx", "src/server.ts"]
