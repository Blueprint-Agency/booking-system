import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { Schibsted_Grotesk } from "next/font/google";
import { Plus } from "lucide-react";
import { BookingDemo } from "@/components/platform-site/booking-demo";
import { Pricing } from "@/components/platform-site/pricing";
import styles from "@/components/platform-site/platform-site.module.css";
import { ROOT_DOMAIN, isPlatformHost } from "@/lib/tenant-host";

const display = Schibsted_Grotesk({
  subsets: ["latin"],
  style: ["normal", "italic"],
  variable: "--font-platform",
});

const TITLE = "ReserveToday: booking system for studios";
const DESCRIPTION =
  "Classes, credits, memberships, private sessions, staff leave and instructor pay in one booking system, on your studio's own address. No per-booking fee.";

export const metadata: Metadata = {
  metadataBase: new URL(`https://${ROOT_DOMAIN}`),
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: "/" },
  openGraph: { title: TITLE, description: DESCRIPTION, url: "/", type: "website" },
  // Staging serves the same page on its own root domain; only one belongs in search.
  robots: { index: process.env.NEXT_PUBLIC_APP_ENV === "production" },
};

const PHONE = "+60 12-628 6586";
const EMAIL = "askblueprintagency@gmail.com";
const DEMO_URL = `https://wa.me/60126286586?text=${encodeURIComponent(
  "Hi, I'd like to book a demo of ReserveToday for my studio.",
)}`;

const REPLACES = [
  [
    "Updating the timetable in three places",
    "One timetable that members, instructors and the front desk all see",
  ],
  [
    "Tracking packages in a spreadsheet",
    "Credits come off at booking and go back when your cancellation policy says so",
  ],
  ["Messaging the next person when a spot opens", "A waitlist for every full class"],
  [
    "Arranging leave over chat",
    "Instructors ask for leave in the app, and you approve it there",
  ],
  [
    "Working out pay from attendance sheets",
    "Pay recorded on each session and added up for you",
  ],
] as const;

const MEMBERS = [
  "Book, cancel and join a waitlist",
  "Buy credits, memberships and workshop places",
  "Request private sessions",
  "Pay by card or PayNow",
  "Mark attendance with a QR code",
  "See balances, bookings and receipts",
];

const TEAM = [
  "Schedule classes, rooms and instructors",
  "See who's booked and mark attendance",
  "Sell packages and record refunds",
  "Create promo codes and corporate packages",
  "Approve leave and set instructor pay",
  "Compare takings across locations",
];

const FAQ = [
  {
    q: "Are there per-booking, per-member or per-sale fees?",
    a: "No. The plan price is the whole software cost. Card processing is charged by the payment provider, not by us.",
  },
  {
    q: "What does a second location cost?",
    a: "Nothing extra, up to the number of locations in your plan. Studio covers two and Group covers five. Past five, we quote.",
  },
  {
    q: "Is there a free trial?",
    a: "No. An empty account can't show you whether the system fits. We run a demo on your own timetable, class types and packages instead.",
  },
  {
    q: "Do my members get a mobile app?",
    a: "Not one from the app stores. Members book in their phone's browser, on your studio's address.",
  },
  {
    q: "Does it build my website as well?",
    a: "No. It runs booking, the timetable, checkout and member accounts. If you need a website too, that is a separate project we can do.",
  },
  {
    q: "Can you move my members across?",
    a: "Yes. Members, credit balances, active packages and future bookings come over for a one-off RM 1,500 to 3,000, depending on how much history there is and the format it's in.",
  },
  {
    q: "Who owns the data?",
    a: "You do. CSV export is on the Group plan, and available on request on any plan.",
  },
];

function DemoLink({ children = "Book a demo" }: { children?: React.ReactNode }) {
  return (
    <a className={styles.primary} href={DEMO_URL} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

/**
 * The platform's product page: `/` on the bare root domain, through the proxy's
 * rewrite. A studio's hostname has no such page.
 */
export default async function PlatformSitePage() {
  if (!isPlatformHost((await headers()).get("host"))) notFound();

  return (
    <div className={`${display.variable} ${styles.site}`}>
      <a className={styles.skip} href="#main">
        Skip to content
      </a>
      <header className={styles.nav}>
        <a className={styles.mark} href="#main">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/brand/platform-mark.svg" alt="" width={28} height={28} />
          ReserveToday
        </a>
        <nav aria-label="Page">
          <a href="#features">Features</a>
          <a href="#pricing">Pricing</a>
          <a href="#faq">FAQ</a>
        </nav>
        <DemoLink />
      </header>

      <main id="main">
        <section className={styles.hero}>
          <div>
            <h1>
              Your calendar <em>is</em> the business.
            </h1>
            <p className={styles.lede}>
              ReserveToday runs your classes, credits, memberships, staff leave and instructor pay,
              on your studio&rsquo;s own address.
            </p>
            <div className={styles.actions}>
              <DemoLink />
              <a className={styles.secondary} href="#pricing">
                See the price
              </a>
            </div>
            <p className={styles.note}>From RM 149 a month. No per-booking or per-member fee.</p>
          </div>
          <div>
            <BookingDemo />
            <p className={styles.demoNote}>
              Try it: book the class, then mark attendance at the front desk.
            </p>
          </div>
        </section>

        <section className={styles.band}>
          <div className={styles.inner}>
            <h2>
              Stop doing it <em>by hand</em>.
            </h2>
            <dl className={styles.replaces}>
              {REPLACES.map(([before, after]) => (
                <div key={before}>
                  <dt>{before}</dt>
                  <dd>{after}</dd>
                </div>
              ))}
            </dl>
          </div>
        </section>

        <section id="features" className={styles.inner}>
          <h2>
            One system for your members <em>and</em> your team.
          </h2>
          <div className={styles.sides}>
            <div className={styles.side}>
              <h3>The booking site</h3>
              <p className={styles.address}>yourstudio.reservetoday.app</p>
              <ul>
                {MEMBERS.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
            <div className={`${styles.side} ${styles.sideTeam}`}>
              <h3>The staff portal</h3>
              <p className={styles.address}>yourstudio.portal.reservetoday.app</p>
              <ul>
                {TEAM.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          </div>
        </section>

        <section id="pricing" className={styles.band}>
          <div className={styles.inner}>
            <h2>
              A second studio, <em>not</em> a second bill.
            </h2>
            <p className={styles.intro}>
              Each plan covers a set number of locations. We take no cut of what you sell.
            </p>
            <Pricing demoUrl={DEMO_URL} />
            <p className={styles.small}>Prices don&rsquo;t include card processing fees.</p>
          </div>
        </section>

        <section id="faq" className={styles.inner}>
          <h2>
            Questions <em>after</em> the price.
          </h2>
          <div className={styles.faq}>
            {FAQ.map(({ q, a }) => (
              <details key={q}>
                <summary>
                  {q}
                  <Plus aria-hidden />
                </summary>
                <p>{a}</p>
              </details>
            ))}
          </div>
        </section>

        <section className={styles.closing}>
          <h2>See it run your own timetable.</h2>
          <p>Send us your week, and we&rsquo;ll set up the demo with it.</p>
          <div className={styles.actions}>
            <DemoLink>Message us on WhatsApp</DemoLink>
            <a className={styles.secondary} href={`mailto:${EMAIL}`}>
              Email us
            </a>
          </div>
        </section>
      </main>

      <footer className={styles.footer}>
        <p>
          ReserveToday, by{" "}
          <a href="https://www.blueprintdigital.my" target="_blank" rel="noreferrer">
            Blueprint
          </a>
        </p>
        <p>
          <a href={DEMO_URL} target="_blank" rel="noreferrer">
            WhatsApp {PHONE}
          </a>
          <a href={`mailto:${EMAIL}`}>{EMAIL}</a>
        </p>
        <p>Already a member somewhere? Use the address your studio gave you.</p>
      </footer>
    </div>
  );
}
