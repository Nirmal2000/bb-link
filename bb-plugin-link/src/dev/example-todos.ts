/**
 * Types the scaffold's example `app.tsx` still imports through `server.ts`.
 * Nothing serves these methods. Delete with that example.
 */
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const todoSchema = z.object({ id: z.string(), title: z.string(), done: z.boolean(), createdAt: z.string() });
export type Todo = z.infer<typeof todoSchema>;
export const rpcContract = defineRpcContract({
  todos_list: { input: z.null(), output: z.object({ todos: z.array(todoSchema) }) },
  todos_add: { input: z.object({ title: z.string() }), output: todoSchema },
  todos_set_done: { input: z.object({ id: z.string(), done: z.boolean() }), output: todoSchema },
  todos_remove: { input: z.object({ id: z.string() }), output: z.object({ removed: z.boolean() }) },
});
