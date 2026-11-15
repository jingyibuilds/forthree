import ReadingLog from "@/components/reading-log";
import Shell from "@/components/shell";

export const dynamic = "force-dynamic";

// Her reading log at a glance (owner, 2026-11-13): every session so far, the
// readings she ticked and her note. It is read here and changed on each
// session's own page, so there is one place to change a thing.
export default async function ReadingLogPage() {
  // The log is drawn in the browser, which holds the record on the web trial
  // too; only Ask's state is read here, and there is none to read on the web.
  return (
    <Shell active="/reading-log">
      <h1>Reading log</h1>
      <p className="sub">What you have read, and your note for each session. Change either on the session’s own page.</p>
      <ReadingLog />
    </Shell>
  );
}
