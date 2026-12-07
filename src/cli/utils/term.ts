/**
 * Minimal terminal helpers for the CLI (colors, status lines, prompts), so library users do not
 * install chalk, ora or inquirer.
 */
import readline from 'readline';

const CODES = {
  bold: [1, 22], dim: [2, 22], red: [31, 39], green: [32, 39], yellow: [33, 39], blue: [34, 39],
  magenta: [35, 39], cyan: [36, 39], white: [37, 39], gray: [90, 39],
} as const;
type StyleName = keyof typeof CODES;
export type Style = ((text: unknown) => string) & { [K in StyleName]: Style };

const colorOn = () => !process.env.NO_COLOR && !!process.stdout.isTTY;

const style = (open: string, close: string): Style =>
  new Proxy(((text: unknown) => (colorOn() && open ? open + String(text) + close : String(text))) as Style, {
    get: (fn, key) => {
      if (typeof key === 'string' && key in CODES) {
        const [a, b] = CODES[key as StyleName];
        return style(open + `\x1b[${a}m`, `\x1b[${b}m` + close);
      }
      return (fn as any)[key];
    },
  });

/** `color.bold.green('done')`; plain text when NO_COLOR is set or output is not a terminal. */
export const color: Style = style('', '');

/** A status line: `const s = status('Saving').start(); …; s.succeed('Saved')`. */
export function status(initial = '') {
  const s = {
    text: initial,
    start(text?: string) { if (text !== undefined) s.text = text; if (s.text) process.stderr.write(color.gray('… ' + s.text) + '\n'); return s; },
    succeed(text?: string) { console.log(color.green('✔ ') + (text ?? s.text)); return s; },
    fail(text?: string) { console.error(color.red('✖ ') + (text ?? s.text)); return s; },
    warn(text?: string) { console.warn(color.yellow('⚠ ') + (text ?? s.text)); return s; },
    info(text?: string) { console.log(color.cyan('ℹ ') + (text ?? s.text)); return s; },
    stop() { return s; },
  };
  return s;
}

export interface Question {
  type?: 'input' | 'number' | 'password' | 'confirm' | 'list';
  name: string;
  message: string;
  default?: any | ((answers: Record<string, any>) => any);
  choices?: Array<string | { name: string; value: any }>;
  when?: (answers: Record<string, any>) => boolean | Promise<boolean>;
  validate?: (input: any, answers: Record<string, any>) => boolean | string | Promise<boolean | string>;
}

function ask(question: string, hidden = false): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
  if (hidden) (rl as any)._writeToOutput = (s: string) => { if (s.includes(question)) process.stdout.write(s); };
  return new Promise(resolve => rl.question(question, a => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(a); }));
}

/** Asks each question in turn (input, number, password, confirm, list) and returns the answers. */
export async function prompt(questions: Question[]): Promise<Record<string, any>> {
  const answers: Record<string, any> = {};
  for (const q of questions) {
    if (q.when && !(await q.when(answers))) continue;
    const def = typeof q.default === 'function' ? q.default(answers) : q.default;
    for (;;) {
      let value: any;
      if (q.type === 'list') {
        const choices = (q.choices ?? []).map(c => (typeof c === 'string' ? { name: c, value: c } : c));
        choices.forEach((c, i) => console.log(`  ${i + 1}) ${c.name}`));
        const d = choices.findIndex(c => c.value === def);
        const raw = (await ask(`${q.message} (1-${choices.length})${d >= 0 ? ` [${d + 1}]` : ''} `)).trim();
        const i = raw === '' && d >= 0 ? d : Number(raw) - 1;
        if (!Number.isInteger(i) || !choices[i]) { console.log(color.red('Pick a number from the list.')); continue; }
        value = choices[i].value;
      } else if (q.type === 'confirm') {
        const raw = (await ask(`${q.message} ${def ? '(Y/n)' : '(y/N)'} `)).trim().toLowerCase();
        value = raw === '' ? !!def : raw.startsWith('y');
      } else {
        const raw = await ask(`${q.message}${def !== undefined && q.type !== 'password' ? ` (${def})` : ''} `, q.type === 'password');
        value = raw === '' && def !== undefined ? def : raw;
        if (q.type === 'number') {
          value = Number(value);
          if (!Number.isFinite(value)) { console.log(color.red('Enter a number.')); continue; }
        }
      }
      const ok = q.validate ? await q.validate(value, answers) : true;
      if (ok !== true) { console.log(color.red(typeof ok === 'string' ? ok : 'Invalid value.')); continue; }
      answers[q.name] = value;
      break;
    }
  }
  return answers;
}
