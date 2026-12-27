// Runs in the browser before the app hydrates, so errors from the first render are caught too.
import { readAhead } from "@/lib/portal-auth";
import { startTelemetry } from "@/lib/telemetry";

startTelemetry();
readAhead();
