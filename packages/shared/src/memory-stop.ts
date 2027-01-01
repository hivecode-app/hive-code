// What a worker reads when its run was stopped because of memory. hq writes it into the output of a run it stopped itself
// (packages/hq/src/heavy-run.ts), company-run writes it after the ceiling of its class did (packages/mcp-company/src/run.ts).

/** How company-run ends when the command met its memory ceiling: SIGKILL's own code. A run hq stopped is a killed shell, and its agent picks the code (Claude Code says 1). */
export const MEMORY_STOP_CODE = 137;

export interface MemoryStop {
  command: string;
  /** what the run held when it was stopped; absent under company-run, where it is the ceiling itself */
  usedMb?: number;
  /** the limit it met: the shift's at that moment, or its class's under company-run */
  limitMb: number | null;
  where: 'shift' | 'queue';
  /** how many times this same run was stopped for memory in the last day, with this one */
  times: number;
}

const gb = (mb: number) => `${(mb / 1024).toFixed(1)}GB`;

export function memoryStopText(s: MemoryStop): string {
  const command = s.command.replace(/\s+/g, ' ').slice(0, 200);
  const held = s.where === 'queue'
    ? `הריצה הגיעה לתקרת הזיכרון שלה בתור${s.limitMb ? `, ${gb(s.limitMb)}` : ''}.`
    : `הריצה תפסה ${gb(s.usedMb ?? 0)}${s.limitMb ? `, והמגבלה של כל העבודה שלך הייתה ${gb(s.limitMb)}` : ''}. היא האטה גם את השיחה עצמה, והייתה עלולה להפיל אותה.`;
  const again = s.where === 'queue'
    ? 'להריץ שוב בחלקים: חלק מהקבצים בכל פעם, או פחות תהליכים במקביל.'
    : 'להריץ שוב דרך התור ובחלקים: `company-run -- <הפקודה>`, עם חלק מהקבצים בכל פעם או פחות תהליכים במקביל.';
  return [
    'השרת עצר את הריצה הזאת בגלל זיכרון. זו לא בדיקה שנכשלה, והפלט עד כאן לא אומר כלום על הקוד.',
    `מה נעצר: \`${command}\`, עם כל התהליכים שהיא פתחה. שום דבר אחר לא נעצר.`,
    `למה: ${held}`,
    ...(s.times < 2 ? [`מה לעשות: ${again}`] : [
      `זו הפעם ה-${s.times} שאותה ריצה נעצרת בגלל זיכרון. לא להריץ אותה שוב כמו שהיא.`,
      'קודם למצוא מה ממלא את הזיכרון: מטמון ישן של בדיקות או בנייה (ב-Flutter: `build/test_cache`, לבדוק עם `du -sh` ולמחוק), קובץ בדיקה אחד שגדל בלי סוף, או יותר מדי תהליכים במקביל.',
      `רק אחרי שמשהו השתנה: ${again} אם הסיבה לא ברורה, לספר לראש הצוות.`,
    ]),
  ].join('\n');
}
