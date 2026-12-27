/**
 * The Grafana Faro SDK and its start-up, in a module of their own so the pages'
 * first scripts do not carry it: `telemetry.ts` fetches this once the page has
 * loaded, or as soon as there is an error to send. Nothing else may import it.
 */
import { getWebInstrumentations, initializeFaro, type Faro } from "@grafana/faro-web-sdk";
import { tenantUrlRedactor } from "./telemetry-redaction";

export function startFaro(url: string): Faro {
  return initializeFaro({
    url,
    app: { name: "fe-portal", environment: process.env.NEXT_PUBLIC_APP_ENV },
    instrumentations: getWebInstrumentations({ captureConsole: false }),
    // The tenancy rule, on the way out: no studio's slug reaches Grafana.
    beforeSend: tenantUrlRedactor(),
  });
}
