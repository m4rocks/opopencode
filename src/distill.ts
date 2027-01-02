import { blood } from "./core.ts";

/** A failing check's output cut to the lines around what went wrong, and its end. */
export const distill = (raw: string): string => blood("chat.distill", [raw]);
