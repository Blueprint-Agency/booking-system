-- A new Instructor starts with Manage PT sessions off (be/docs/adr/0019). The default alone: every row there
-- is keeps what it holds.
-- breaks-previous-release: that build's tests say a new instructor holds all three; it runs unchanged, and only starts new ones without PT, as meant
-- Every portal request by an instructor reads this table: give up rather than queue them behind a slow one.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "instructors" ALTER COLUMN "permissions" SET DEFAULT '{schedule_classes,manage_rosters}'::instructor_permission[];
