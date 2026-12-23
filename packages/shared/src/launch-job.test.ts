import { describe, expect, test } from "bun:test";
import { renderLaunchJob, type LaunchJob } from "./launch-job";

const JOB: LaunchJob = {
  label: "local.minsky.example",
  programArguments: ["/bin/sh", "-c", 'echo "<a> & b"'],
  processType: "Interactive",
};

describe("renderLaunchJob", () => {
  test("writes the chosen type next to the program", () => {
    expect(renderLaunchJob(JOB)).toContain(
      "  <key>ProcessType</key>\n  <string>Interactive</string>"
    );
    expect(renderLaunchJob({ ...JOB, processType: "Background" })).toContain(
      "<string>Background</string>"
    );
  });

  test("escapes text, so an argument cannot change the entry", () => {
    const entry = renderLaunchJob(JOB);
    expect(entry).toContain("<string>echo &quot;&lt;a&gt; &amp; b&quot;</string>");
    expect(entry).not.toContain("<a>");
  });

  test("leaves out what was not given", () => {
    const entry = renderLaunchJob(JOB);
    expect(entry).not.toContain("KeepAlive");
    expect(entry).not.toContain("undefined");
  });

  test("tells a job that always restarts from one that restarts after a failure", () => {
    expect(renderLaunchJob({ ...JOB, keepAlive: true })).toContain(
      "  <key>KeepAlive</key>\n  <true/>"
    );
    expect(renderLaunchJob({ ...JOB, keepAlive: "on-failure" })).toContain(
      "  <key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>"
    );
  });

  test("a job without a type does not compile", () => {
    const { processType: _omitted, ...withoutType } = JOB;
    // @ts-expect-error -- the type is required, which is the point of this module
    const job: LaunchJob = withoutType;
    expect(job.processType).toBeUndefined();
  });
});
