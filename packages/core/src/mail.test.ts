import { expect, test } from "vitest";
import {
  MAIL_DRAFT_NOTE, draftBodyOf, draftFileText, mailHome, mailReplyQuiet, noticeOf, replyDraftsOn, validateMailReplyDraft, validateMailTriage, type MailReplyDraft
} from "./mail";

test("a reply with no wait behind it is a message that needs the person's answer; a named wait must still be open", () => {
  const item = (waitingId: string) => ({ items: [{ uid: 1, kind: "reply" as const, title: "", waitingId, why: "导师要数据" }] });
  expect(validateMailTriage(item(""), [1], [])).toMatchObject({ items: [{ waitingId: "" }] });
  expect(validateMailTriage(item("wait-1"), [1], ["wait-1"])).toMatchObject({ items: [{ waitingId: "wait-1" }] });
  expect(() => validateMailTriage(item("wait-gone"), [1], ["wait-1"])).toThrow("MAIL_TRIAGE_INVALID");
});

test("a draft needs a body and its points, a day as YYYY-MM-DD, and never says it was sent", () => {
  const good = { needsReply: true, why: "导师要周五前的数据", subject: "Re: 数据", body: "老师好，数据【请确认：周五前】发您。", points: ["确认周五前发数据", " "], replyBy: "2026-10-23" };
  expect(validateMailReplyDraft(good).points).toEqual(["确认周五前发数据"]);
  expect(() => validateMailReplyDraft({ ...good, body: "" })).toThrow("MAIL_REPLY_DRAFT_INVALID");
  expect(() => validateMailReplyDraft({ ...good, replyBy: "周五" })).toThrow("MAIL_REPLY_DRAFT_INVALID");
  expect(() => validateMailReplyDraft({ ...good, body: "已为你发送了回复。" })).toThrow("MAIL_REPLY_DRAFT_INVALID");
  // No answer needed: nothing else is required.
  expect(validateMailReplyDraft({ needsReply: false, why: "自动通知", subject: "", body: "", points: [], replyBy: "" }).needsReply).toBe(false);
});

test("the draft file starts with the note that the person sends it; a copy takes the body alone", () => {
  const text = draftFileText({ from: "Prof Lin <lin@uni.edu>", subject: "测量数据", date: "2026-10-19T08:00:00Z" },
    { subject: "", body: "老师好，\n\n数据周五前发您。\n\n【署名】" });
  expect(text.split("\n")[0]).toBe(`> ${MAIL_DRAFT_NOTE}`);
  expect(text).toContain("主题：Re: 测量数据");
  expect(draftBodyOf(text)).toBe("老师好，\n\n数据周五前发您。\n\n【署名】");
  expect(draftBodyOf(text)).not.toContain("Crossline");
});

test("messages about drafts follow the nudges' quiet rules", () => {
  const base = { clock: "10:00", timerRunning: false, inMeeting: false, answeredRecently: false, level: "normal", muted: false };
  expect(mailReplyQuiet(base)).toBeUndefined();
  expect(mailReplyQuiet({ ...base, clock: "23:30" })).toBe("night");
  expect(mailReplyQuiet({ ...base, clock: "07:59" })).toBe("night");
  expect(mailReplyQuiet({ ...base, timerRunning: true })).toBe("busy");
  expect(mailReplyQuiet({ ...base, inMeeting: true })).toBe("busy");
  expect(mailReplyQuiet({ ...base, answeredRecently: true })).toBe("busy");
  expect(mailReplyQuiet({ ...base, muted: true })).toBe("muted");
  expect(mailReplyQuiet({ ...base, level: "off" })).toBe("notify_off");
  expect(replyDraftsOn(undefined)).toBe(true);
  expect(replyDraftsOn("off")).toBe(false);
});

test("a mail that only asks to look at something is the triage Skill's `reminder` kind, in any language, and needs a title", () => {
  const item = (kind: string, title: string) => ({ uid: 1, kind, title, waitingId: "", why: "", serves: "", known: "", courseStaff: false, due: "",
    money: { event: "", amount: 0, amountLabel: "", currency: "", merchant: "", category: "", occurredOn: "", refs: [], last4: "", instrument: "" },
    trip: { city: "", country: "", from: "", to: "", quote: "" } });
  expect(validateMailTriage({ items: [item("reminder", "Check an unrecognised charge on the Chase card")] }, [1], []).items[0]!.kind).toBe("reminder");
  expect(() => validateMailTriage({ items: [item("reminder", " ")] }, [1], [])).toThrow("MAIL_TRIAGE_INVALID");
});

test("notice picks the home (2026-12-01): log is recorded only, know waits for the brief, act is pushed at once whatever its due day", () => {
  const home = (kind: string, notice: "act" | "know" | "log", extra: { waitingId?: string; courseStaff?: boolean; due?: string } = {}) =>
    mailHome({ kind: kind as "info", ...(notice ? { notice } : {}), waitingId: extra.waitingId ?? "", courseStaff: extra.courseStaff ?? false, due: extra.due ?? "" });
  expect(home("info", "log")).toEqual({ home: "log", urgent: false });
  expect(home("info", "know")).toEqual({ home: "brief", urgent: false });
  expect(home("reminder", "log")).toEqual({ home: "log", urgent: false });
  // 「要我处理的当场推送」: a far due day or none is pushed too.
  expect(home("reminder", "act", { due: "2026-12-02" })).toEqual({ home: "nudge", urgent: true });
  expect(home("reminder", "act", { due: "2026-12-09" })).toEqual({ home: "nudge", urgent: true });
  expect(home("reminder", "act")).toEqual({ home: "nudge", urgent: true });
  expect(home("todo", "act", { due: "2026-12-20" })).toEqual({ home: "capture", urgent: true });
  expect(home("todo", "know")).toEqual({ home: "brief", urgent: false });
  // The one floor code keeps: a course's due day is scheduled whatever the notice — silently when it is only an app's reminder.
  expect(home("todo", "log", { courseStaff: true, due: "2026-12-05" })).toEqual({ home: "capture", urgent: false });
  expect(home("reply", "log", { waitingId: "w1" })).toEqual({ home: "path", urgent: false });
  expect(home("reply", "act")).toEqual({ home: "draft", urgent: true });
  expect(home("reply", "log").home).toBe("log");
  // An answer from before the field: what used to be shown still is, the rest is logged.
  expect(noticeOf({ kind: "todo" })).toBe("act");
  expect(noticeOf({ kind: "info" })).toBe("log");
});
