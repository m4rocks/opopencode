import { assert, object, text } from "./tools.ts";

type Json = any;
interface Todo { content: string; status: "pending" | "in_progress" | "completed" | "cancelled" }

const summary = (todos: Todo[]) => {
  if (todos.length === 0) return "Checklist cleared.";
  const now = todos.filter((todo) => todo.status === "in_progress").map((todo) => todo.content);
  return `${todos.filter((todo) => todo.status === "completed").length}/${todos.length} completed.${now.length > 0 ? ` In progress: ${now.join(", ")}. Mark it completed before you move on.` : ""}`;
};

/**
 * The checklist above the message box. OpenCode draws it for any tool of this name, but keeps its own behind an
 * experimental flag. Agents that come with a plan of their own, such as Antigravity, don't need it.
 */
export const addTodo = (ctx: Json) => ctx.tool.transform((editor: Json) => editor.add({
  name: "todowrite",
  options: { codemode: false },
  description: "Show the user a checklist of your plan. Use it for work with 3 or more steps, or several tasks at once; skip it for a single simple task. Send the whole list each time. Keep one item in_progress, and mark each one completed as soon as it is done, not at the end.",
  input: object({ todos: { type: "array", description: "The whole list, in order", items: object({ content: text("The step, in a few words"), status: { type: "string", enum: ["pending", "in_progress", "completed", "cancelled"] } }) } }),
  async execute(input: { todos: Todo[] }, call: Json) {
    await assert(ctx, call, "todowrite", ["*"]);
    return { content: summary(input.todos) };
  },
}));
