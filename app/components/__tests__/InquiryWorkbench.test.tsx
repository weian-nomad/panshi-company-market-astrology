import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { EventChecksList } from "@/app/components/InquiryWorkbench";
import type { InquiryPayload } from "@/lib/inquiry-types";

type Checks = InquiryPayload["events"]["checks"];

test("TPEx unavailable caveat renders in the DOM instead of being dropped", () => {
  // Mirrors exactly what app/api/inquiry/route.ts merges into
  // payload.events.checks for a TPEx (market !== "TWSE") symbol after
  // lib/company-events.ts's WP-C fix: the official-events check must show
  // state:"unavailable" with the TPEx caveat text, never "checked"/"found".
  const checks: Checks = [
    {
      label: "交易所開休市排程",
      state: "checked",
      detail: "已依證交所公告行事曆校正目標日。",
    },
    {
      label: "官方公司事件",
      state: "unavailable",
      detail: "TPEx 上櫃事件（除權息/股東會/重大訊息/暫停交易）尚未接入，本次未核對，請自行至 TPEx 官網確認。",
    },
    {
      label: "法說與財報排程",
      state: "not-integrated",
      detail: "法說與財報排程尚未完整覆蓋，仍需回原始公告核對。",
    },
  ];

  const markup = renderToStaticMarkup(<EventChecksList checks={checks} />);

  assert.match(markup, /data-state="unavailable"/);
  assert.match(markup, /TPEx 上櫃事件（除權息\/股東會\/重大訊息\/暫停交易）尚未接入/);
  assert.match(markup, /請自行至 TPEx 官網確認/);
  // The caveat must not be silently downgraded to a "checked"/"found" look.
  assert.doesNotMatch(markup, /data-state="found"/);
});

test("TWSE checked/found states still render unchanged (regression)", () => {
  const checks: Checks = [
    {
      label: "官方公司事件",
      state: "found",
      detail: "在目標日前後 7 天找到 1 筆已接入事件。",
    },
    {
      label: "法說與財報排程",
      state: "not-integrated",
      detail: "法說與財報排程尚未完整覆蓋，仍需回原始公告核對。",
    },
  ];

  const markup = renderToStaticMarkup(<EventChecksList checks={checks} />);

  assert.match(markup, /data-state="found"/);
  assert.match(markup, /在目標日前後 7 天找到 1 筆已接入事件/);
  assert.doesNotMatch(markup, /data-state="unavailable"/);
});
