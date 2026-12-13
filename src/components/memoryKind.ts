import { Gavel, SquareCheckBig, BookOpen, TriangleAlert, GraduationCap, SlidersHorizontal, MessageSquareWarning, ShieldQuestion, ShieldAlert, CircleHelp, CircleOff, Bug, Lightbulb, Tag } from "lucide";
import { MemoryIcon, type Icon } from "./icons";

/** Enabled starters have distinct icons; unvetted candidates use a tag until reviewed for activation. */
const KIND_ICONS: Record<string, Icon> = {
  decision: Gavel, memory: MemoryIcon, action: SquareCheckBig,
  "request.do": SquareCheckBig, work_item: SquareCheckBig, next_steps: SquareCheckBig,
  coding_rule: BookOpen, gotcha: TriangleAlert, lesson_learned: GraduationCap,
  preference: SlidersHorizontal, human_correction: MessageSquareWarning,
  approval_needed: ShieldQuestion, risky_action_flagged: ShieldAlert,
  unverified_claim: CircleHelp, blocker: CircleOff, bug_report: Bug, feature_request: Lightbulb,
};

export const momentIcon = (kind: string): Icon => KIND_ICONS[kind] ?? Tag;
