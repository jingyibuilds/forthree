"use client";

import { useEffect, useRef, useState } from "react";
import { studyFetch } from "@/lib/study-fetch";

// The teacher on the page, in its two jobs. `annotate` reads an accepted run
// and says what is particular to hers (REBUILD.md R3/R4). `diagnose` reads a
// paste the gate has just refused and says what that paste *is* — the one
// thing a `contains_all` check cannot know, and the moment the page used to
// show a verdict written months before her (DECISIONS §4).
//
// It adds to the deterministic page and never replaces it. But a failure is
// no longer silent: an unexplained blank reads as a product with nothing to
// say, and the owner spent an afternoon on 2026-11-14 believing exactly that
// while three calls failed and were billed (LESSONS L-UI-14).
const WORDS = {
  annotate: {waiting: "Reading your run…", heading: "What your run shows"},
  diagnose: {waiting: "Reading what you pasted…", heading: "What you pasted"},
} as const;

const WHY: Record<string, string> = {
  not_configured: "The course’s AI key is not set on this machine, so there is no note here. Everything the page decided above stands on its own.",
  over_cap: "The day’s budget for notes is used up; there will be one again tomorrow. Everything the page decided above stands on its own.",
};
const FAILED = "The note could not be written this time. Everything the page decided above stands on its own.";

export default function TeacherNote({
  part, attempt, feature = "annotate",
}: {part: string; attempt: number; feature?: "annotate" | "diagnose"}) {
  const [text, setText] = useState<string | null>(null);
  const [why, setWhy] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(true);
  const asked = useRef("");

  useEffect(() => {
    const key = `${part}-${attempt}-${feature}`;
    if (asked.current === key) return;
    asked.current = key;
    setWaiting(true);
    setText(null);
    setWhy(null);
    studyFetch("/api/llm", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({feature, part, attempt}),
    })
      .then(response => response.json().catch(() => null))
      .then(data => {
        if (typeof data?.text === "string" && data.text) return setText(data.text);
        // A closed door is not a fault and says nothing; a configured teacher
        // that could not answer is a fault, and says so in her words.
        const reason = typeof data?.reason === "string" ? data.reason : "";
        if (reason === "ai_not_allowed" || reason === "nothing_to_diagnose" || reason === "older_version") return;
        setWhy(WHY[reason] ?? FAILED);
      })
      .catch(() => setWhy(FAILED))
      .finally(() => setWaiting(false));
  }, [part, attempt, feature]);

  const words = WORDS[feature];
  if (waiting) return <p className="teacher waiting">{words.waiting}</p>;
  if (why) return <p className="teacher quiet">{why}</p>;
  if (!text) return null;
  return (
    <div className="teacher">
      <b>{words.heading}</b>
      {text.split(/\n{2,}/).map((paragraph, index) => (
        <p key={index}>
          {/* `code` in its answer is shown as code, not as backticks. */}
          {paragraph.split(/(`[^`]+`)/).map((piece, at) =>
            /^`[^`]+`$/.test(piece) ? <code key={at}>{piece.slice(1, -1)}</code> : piece)}
        </p>
      ))}
    </div>
  );
}
