"use client";

import { useState } from "react";
import { Check, QrCode } from "lucide-react";
import styles from "./platform-site.module.css";

type Stage = "open" | "booked" | "arrived";

const OTHERS = [
  { name: "Mei Ling T.", paid: "Unlimited" },
  { name: "Priya S.", paid: "1 credit" },
  { name: "Daniel K.", paid: "1 credit" },
] as const;

const SAID: Record<Stage, string> = {
  open: "",
  booked: "Booked. One credit used, and Aina is on the front desk's class list.",
  arrived: "Aina is marked attended, on both screens.",
};

/**
 * One booking, seen from both sides: what the member does on the phone changes
 * the class list at the front desk, and marking attendance there changes the phone.
 * Everything in it is invented and nothing leaves the page.
 */
export function BookingDemo() {
  const [stage, setStage] = useState<Stage>("open");
  const booked = stage !== "open";
  const credits = booked ? 7 : 8;

  return (
    <div className={styles.demo}>
      <section className={styles.phone} aria-label="The member's phone">
        <header className={styles.phoneTop}>
          <span>Your credits</span>
          <strong key={credits} className={styles.tick}>
            {credits} left
          </strong>
        </header>
        <div className={styles.phoneBody}>
          <p className={styles.when}>Tue, 09:30 · 50 min</p>
          <p className={styles.className}>Reformer</p>
          <p className={styles.where}>Room B · with Mei</p>
          {booked ? (
            <div className={styles.pass} data-arrived={stage === "arrived"}>
              {stage === "arrived" ? <Check aria-hidden /> : <QrCode aria-hidden />}
              <span>{stage === "arrived" ? "Attended" : "Show this at the door"}</span>
            </div>
          ) : (
            <p className={styles.spots}>3 spots left</p>
          )}
          {stage === "arrived" ? (
            <button type="button" className={styles.phoneButton} onClick={() => setStage("open")}>
              Start again
            </button>
          ) : (
            <button
              type="button"
              className={styles.phoneButton}
              disabled={booked}
              onClick={() => setStage("booked")}
            >
              {booked ? "Booked" : "Book with 1 credit"}
            </button>
          )}
        </div>
      </section>

      <section className={styles.desk} aria-label="The front desk's class list">
        <header className={styles.deskTop}>
          <span>Reformer, 09:30</span>
          <span>{booked ? 10 : 9} of 12 booked</span>
        </header>
        <ul className={styles.roster}>
          {booked && (
            <li className={styles.arrival}>
              <span className={styles.person}>Aina R.</span>
              {stage === "booked" ? (
                <button type="button" className={styles.checkIn} onClick={() => setStage("arrived")}>
                  Mark attended
                </button>
              ) : (
                <span className={styles.in}>Attended</span>
              )}
            </li>
          )}
          {OTHERS.map((other) => (
            <li key={other.name}>
              <span className={styles.person}>{other.name}</span>
              <span className={styles.paid}>{other.paid}</span>
            </li>
          ))}
        </ul>
      </section>
      <p className={styles.srOnly} aria-live="polite">
        {SAID[stage]}
      </p>
    </div>
  );
}
