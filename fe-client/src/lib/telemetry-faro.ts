/**
 * The Faro SDK itself, in a script of its own: `telemetry.ts` loads it once the
 * page is up, so nothing else may import this file (or the SDK) statically.
 */
import { faro, getWebInstrumentations, initializeFaro, type Faro } from "@grafana/faro-web-sdk";
import { tenantUrlRedactor } from "./telemetry-redaction.ts";

export function initFaro(url: string): Faro {
  initializeFaro({
    url,
    app: { name: "fe-client", environment: process.env.NEXT_PUBLIC_APP_ENV },
    instrumentations: getWebInstrumentations({ captureConsole: false }),
    // The tenancy rule, on the way out: no studio's slug reaches Grafana.
    beforeSend: tenantUrlRedactor(),
  });
  return faro;
}
