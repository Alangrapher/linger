// These operations publish a message or card to the Room.
const deliveryOperations = new Set([
  "send",
  "reply",
  "direct",
  "card",
  "sequence",
  "emoji",
  "ask-user",
]);

/** Classifies explicit CLI invocations in native shell text or argv. */
export function isTeamHubMessageDelivery(command: string | string[]): boolean {
  let parsed =
    typeof command === "string"
      ? splitTeamHubCommand(command)
      : { words: command, separators: [] };
  const [shell, flag, script] = parsed.words;
  if (
    parsed.words.length === 3 &&
    /(?:^|\/)(?:ba|da|z)?sh$/.test(shell ?? "") &&
    (flag === "-c" || flag === "-lc") &&
    script
  ) {
    parsed = splitTeamHubCommand(script);
  }
  const { words, separators } = parsed;
  let start = 0;
  for (const end of [...separators, words.length]) {
    // PowerShell uses & to invoke a quoted executable path.
    const offset = words[start] === "&" ? start + 1 : start;
    const [program, group, operation, ...args] = words.slice(offset, end);
    if (isTeamHubWord(program ?? "")) {
      return (
        group === "message" &&
        deliveryOperations.has(operation ?? "") &&
        !args.some(
          (word) => word === "--help" || word === "-h" || word === "--schema",
        )
      );
    }
    // Only skip a directory change or a stage supplying input to the CLI.
    const separator = words[end];
    if (
      separator !== "|" &&
      !(program === "cd" && (separator === "&&" || separator === ";"))
    )
      break;
    start = end + 1;
  }
  return false;
}

export function splitTeamHubCommand(command: string) {
  const { line, body } = splitCommandBody(command);
  return { ...shellWords(line), body };
}

export function isTeamHubWord(word: string): boolean {
  const base = word.split(/[/\\]/).pop()?.toLowerCase() ?? "";
  return base === "teamhub" || base === "teamhub.cmd" || base === "teamhub.exe";
}

function splitCommandBody(command: string): { line: string; body?: string } {
  const normalized = command.replace(/\r\n/g, "\n");
  return (
    splitPowerShellHereString(normalized) ?? splitQuotedHeredoc(normalized)
  );
}

/**
 * Separates a PowerShell single-quoted here-string (`@' ... '@ | <command>`)
 * from the piped command line so `--message-file -` reads its literal body.
 */
function splitPowerShellHereString(
  command: string,
): { line: string; body: string } | undefined {
  const open = /^[ \t\n]*@'[ \t]*\n/u.exec(command);
  if (!open) return undefined;
  const lines = command.slice(open[0].length).split("\n");
  const end = lines.findIndex((line) => line.startsWith("'@"));
  if (end < 0) return undefined;
  const closingLine = lines[end]!;
  const afterClose = [closingLine.slice(2), ...lines.slice(end + 1)].join("\n");
  const pipe = /^[ \t]*\|(?![|&])[ \t\n]*/u.exec(afterClose);
  if (!pipe) return undefined;
  return {
    body: lines.slice(0, end).join("\n"),
    line: afterClose.slice(pipe[0].length),
  };
}

/**
 * Separates a command from the body of its quoted heredoc (`<<'EOF'`), the
 * stdin a `--message-file -` reads. A quoted heredoc's body is literal, so it
 * is exactly the text the command received.
 */
function splitQuotedHeredoc(command: string): { line: string; body?: string } {
  const operator = /<<[ \t]*(['"])([A-Za-z_][A-Za-z0-9_]*)\1/u.exec(command);
  const start = operator ? command.indexOf("\n", operator.index) : -1;
  if (!operator || start < 0) return { line: command };
  const lines = command.slice(start + 1).split("\n");
  const end = lines.indexOf(operator[2]!);
  if (end < 0) return { line: command };
  return {
    line: command.slice(0, start),
    body: lines.slice(0, end).join("\n"),
  };
}

/** Splits a command line into words, honoring single and double quotes. */
function shellWords(command: string) {
  const words: string[] = [];
  const separators: number[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let started = false;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (quote) {
      if (char === quote) quote = undefined;
      else if (
        char === "\\" &&
        quote === '"' &&
        index + 1 < command.length &&
        '"\\$`'.includes(command[index + 1]!)
      )
        current += command[++index];
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (char === "#" && !started) {
      break;
    } else if (char === "\\" && /[|;&'"\s]/.test(command[index + 1] ?? "")) {
      current += command[++index];
      started = true;
    } else if (
      char === ";" ||
      char === "|" ||
      (char === "&" && command[index + 1] === "&")
    ) {
      if (started) words.push(current);
      separators.push(words.length);
      const doubled = char !== ";" && command[index + 1] === char;
      words.push(doubled ? char + command[++index] : char);
      started = false;
      current = "";
    } else if (/\s/.test(char)) {
      if (started) words.push(current);
      current = "";
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (started) words.push(current);
  return { words, separators };
}
