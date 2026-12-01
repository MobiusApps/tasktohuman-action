// What the action writes back to the runner: workflow commands in the log (::error:: and friends, ::add-mask::) and
// step outputs in the GITHUB_OUTPUT file. Every text that comes from the API or the inputs is escaped, so it can never
// start a workflow command of its own.

import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";

/** A command's message: %, CR and LF encoded as the runner expects (the text stays on one line). */
export function escapeData(text) {
  return String(text).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

/** A command's property value (title=…): as escapeData, plus : and , which separate properties. */
export function escapeProperty(text) {
  return escapeData(text).replaceAll(":", "%3A").replaceAll(",", "%2C");
}

/** Writes log lines and workflow commands through `write` (one line each). */
export class Log {
  constructor(write) {
    this.write = write;
  }

  /** A plain log line. Line breaks are replaced, so a value can never begin a line with "::". */
  info(text) {
    this.write(String(text).replace(/[\r\n]+/g, " ") + "\n");
  }

  command(name, message, title) {
    const props = title ? ` title=${escapeProperty(title)}` : "";
    this.write(`::${name}${props}::${escapeData(message)}\n`);
  }

  error(message, title) {
    this.command("error", message, title);
  }

  warning(message, title) {
    this.command("warning", message, title);
  }

  notice(message, title) {
    this.command("notice", message, title);
  }

  /** Tells the runner to hide `secret` in every later log line. */
  mask(secret) {
    if (secret) this.write(`::add-mask::${escapeData(secret)}\n`);
  }
}

/**
 * Step outputs, appended to the GITHUB_OUTPUT file in the runner's heredoc form (name<<delimiter, value, delimiter), so
 * a value may span lines. The delimiter is random, so a value cannot end it early. Without a file (run outside a
 * runner) the outputs are only kept in `values`.
 */
export class Outputs {
  constructor(file) {
    this.file = file;
    this.values = {};
  }

  set(name, value) {
    const text = value === undefined || value === null ? "" : String(value);
    this.values[name] = text;
    if (!this.file) return;
    let delimiter = `ghadelimiter_${randomUUID()}`;
    while (text.includes(delimiter)) delimiter = `ghadelimiter_${randomUUID()}`;
    appendFileSync(this.file, `${name}<<${delimiter}\n${text}\n${delimiter}\n`, "utf8");
  }
}
