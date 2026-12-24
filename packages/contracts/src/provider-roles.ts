import { z } from "zod";

/** Which Auxiliary model a campaign uses: the owner's default, none so that its story model does the work, or a named profile. */
export const auxiliaryModelChoiceSchema = z.union([z.enum(["default", "story"]), z.uuid()]);
export type AuxiliaryModelChoice = z.infer<typeof auxiliaryModelChoiceSchema>;

/** Roles whose profile selects a text model. `intent` is retired and stays readable. */
export function isTextProviderRole(role: string | undefined): role is "text" | "intent" | "auxiliary" {
  return role === "text" || role === "intent" || role === "auxiliary";
}

/** Roles that new text work can run on: the story model and the Auxiliary model. */
export function isTextExecutionRole(role: string | undefined): role is "text" | "auxiliary" {
  return role === "text" || role === "auxiliary";
}
