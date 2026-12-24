"use client";

import { useState } from "react";
import { Check } from "lucide-react";
import { PLATFORM_PLANS, monthlyPrice, ringgit, type BillingPeriod } from "@/lib/platform-plans";
import styles from "./platform-site.module.css";

const PERIODS: { value: BillingPeriod; label: string }[] = [
  { value: "monthly", label: "Monthly" },
  { value: "yearly", label: "Yearly" },
];

export function Pricing({ demoUrl }: { demoUrl: string }) {
  const [period, setPeriod] = useState<BillingPeriod>("yearly");

  return (
    <>
      <div className={styles.periodRow}>
        <div className={styles.period} role="group" aria-label="Billing period">
          {PERIODS.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              aria-pressed={period === value}
              onClick={() => setPeriod(value)}
            >
              {label}
            </button>
          ))}
        </div>
        <p>Two months free when you pay for the year.</p>
      </div>

      <div className={styles.plans}>
        {PLATFORM_PLANS.map((plan) => (
          <article key={plan.name} className={styles.plan}>
            <h3>{plan.name}</h3>
            <p className={styles.price}>
              {plan.price ? (
                <>
                  <strong>{ringgit(monthlyPrice(plan.price, period))}</strong> a month
                </>
              ) : (
                <strong>By quote</strong>
              )}
            </p>
            <p className={styles.billed}>
              {!plan.price
                ? "Billed yearly"
                : period === "yearly"
                  ? `${ringgit(plan.price.yearly)} billed once a year`
                  : "Billed monthly"}
            </p>
            <p className={styles.locations}>{plan.locations}</p>
            <p className={styles.audience}>{plan.audience}</p>
            <a className={styles.planCta} href={demoUrl} target="_blank" rel="noreferrer">
              Book a demo<span className={styles.srOnly}> of {plan.name}</span>
            </a>
            <p className={styles.buildsOn}>
              {plan.buildsOn ? `Everything in ${plan.buildsOn}, plus` : "Includes"}
            </p>
            <ul>
              {plan.features.map((feature) => (
                <li key={feature}>
                  <Check aria-hidden />
                  {feature}
                </li>
              ))}
            </ul>
          </article>
        ))}
      </div>
    </>
  );
}
