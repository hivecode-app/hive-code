# פריסה

**יש דרך אחת לפרוס, והיא `scripts/deploy.sh`.** לא עורכים שום דבר ביד בשרת: לא את `/etc/caddy`, לא יחידות systemd, ולא את `/var/www/hq-app`. כל שינוי נכנס ב-PR, ואחרי המיזוג מריצים:

```bash
cd ~/projects/agent-company
scripts/deploy.sh all          # או hq | app | caddy
scripts/deploy.sh hq --sha <sha>   # רק עד commit מסוים ב-main (או DEPLOY_SHA=<sha>)
```

ספר ההפעלה: [docs/RUNBOOK.md](../docs/RUNBOOK.md).

## מה הסקריפט עושה

1. **בדיקה מקדימה.** רץ רק מ-`~/projects/agent-company` (משם hq רץ), על `main` נקי. אם `origin/main` מקדים, הוא עושה fast-forward. עם `--sha` הוא עושה fast-forward רק עד ה-commit הזה, שחייב להיות ב-`origin/main` ואחרי מה שכבר בפרודקשן, ומדפיס את הטווח שנכנס (`git log prev..sha`) כדי לבדוק אותו מול ה-GO-ים. אם הענף התפצל או שיש שינויים מקומיים, הוא נעצר. הפריסה הראשונה חייבת להיות `all`, כי היא זו שממירה את ה-Caddyfile הראשי. ‏`npm ci` רץ רק כש-`package-lock.json` השתנה, כדי לא להחליף את `node_modules` מתחת ל-hq שרץ.
2. **בדיקות.** `npm ci`, ‏contract, ‏`test:deploy`, ‏typecheck ו-`npm test`. ל-`app` ול-`all` גם `flutter analyze` ו-`flutter test`.
3. **פריסה** של היעד:
   - **`hq`:** כותב את `~/.config/agent-company/hq.env` (הרשאות 600) מתוך `.env` של dictate-server. מקשר ל-`~/.config/systemd/user` את `agent-company-hq`, ‏`agent-company-drift`, ‏`agent-company-disk-clean` ו-`agent-company-offsite-backup` (service ו-timer; ה-timer של האחרון מופעל רק כשיש `offsite` ב-`hq.config.json`), ומסיר את `actions-runner-company` הישן אם הוא עוד שם (company-ci עבר ל-ci-host, `deploy/ci-host/`), ואחרי `daemon-reload` מריץ את השלבים המקומיים של החברה, אם יש (למטה. הם עושים `daemon-reload` משלהם אם הם מוסיפים יחידות). אחרי זה restart ל-hq. בסוף בודק ש-`/health` חזר, ושכל יחידות `company-shift@` שרצו לפני ה-restart עדיין רצות.
   - **`app`:** בונה web בשורש ו-APK ‏(arm64, בלי כתובת שרת: האפליקציה לומדת אותה מקישור הצימוד או ממסך הכניסה). ה-`applicationId` ו-`google-services.json` של הבעלים מ-`<COMPANY_HOME>/company/local/android/` כשהתיקייה קיימת (אחרת `app.hivecode` בלי FCM). בודק את הגודל, את חתימת השחרור (מול ה-`android:apk-key-hash` ב-`auth.origins` של hq.config.json של החברה) ושה-applicationId הוא של ה-APK שבאוויר, ואז כותב release ב-`/var/www/hq-app/releases/<sha>/` (web ו-`agent-company.apk`; את `assetlinks.json` מגיש hq). ההחלפה היא symlink אטומי `current`. נשמרים ה-release הנוכחי, הקודם ושלושת האחרונים.
   - **`caddy`:** מתקין את `deploy/caddy/agent-company.caddy` ל-`/etc/caddy/sites/agent-company.caddy`. ב-Caddyfile הראשי הוא מוודא שיש שורת `import sites/*.caddy` אחת ואין אף בלוק של החברה (`scripts/caddy-main.mjs`). בלוקים של אתרים אחרים (desk, ‏dictate, ‏calltr, ‏k8s) נשארים כמו שהם. ההגדרה נבדקת ב-`caddy validate` לפני ההתקנה, ואחרי זה `reload`.
4. **אימות מקצה לקצה** (`scripts/verify-prod.mjs`), מבחוץ כמו טלפון:
   - `/health` עונה.
   - בלי טוקן נחסמים `/api/board`, ‏WS והכתבה.
   - קוד צימוד הופך ל-token של מכשיר. איתו `/api/board` עונה 200, ה-WS נפתח, וההכתבה עוברת דרך hq. בסוף מכשיר הבדיקה מבוטל, וה-token שלו נחסם.
   - האפליקציה נטענת בשורש, ‏assetlinks מוגש, וה-APK להורדה, בגודל סביר וחתום במפתח ש-hq מכיר.
   - `tab.hq` מגיע למסירת הטאב של hq (‏`127.0.0.1:7422`), ורק ל-`/h/` ול-`/ws/`.
5. **חזרה אחורה.** כל כישלון מחזיר את מה שהריצה הזאת שינתה: את Caddy מהעותק ב-`~/.local/state/agent-company/deploy/caddy-prev/`, את האפליקציה ל-release הקודם, ואת ה-checkout ל-commit הקודם, עם restart ל-hq. קוד היציאה לא אפס.
6. **סיכום בעברית** בסוף הפלט, ונשמר גם ב-`~/.local/state/agent-company/deploy/last-summary.txt`.

## hq: מה צריך לדעת

- **מצב:** `~/.local/state/agent-company/` (`hq.db` WAL, `api-token`, `vapid.json`, `hq.sock`, `backups/`, `shifts/`). כולם במצב 600.
- **`hq.sock`:** ה-ingest של mcp-company וה-hooks (`/v1/ops`, `/v1/recall`, לפי `packages/shared/src/company-api.ts`). בלי טוקן, ההרשאה היא הרשאת הקובץ.
- **משמרות:** כל משמרת היא מופע של `packages/shift-host/systemd/company-shift@.service`. hq מקשר את ה-template ל-`~/.config/systemd/user` בהפעלה הראשונה, כותב `shifts/<shift>/host-args.json` (עם `shift` ו-`shift-no` מה-store), ומריץ `enable --now`. משמרת שהופעלה ב-enable חוזרת אחרי אתחול. כשמשמרת נגמרת, hq מריץ עליה `disable --now`.
- **טוקן ל-API:** `node packages/hq/src/main.ts token`.
- **גיבוי ידני:** `node packages/hq/src/main.ts backup`. בנוסף hq מגבה כל שעה לבד, ושומר 48 אחרונים.
- **הגדרות:** `~/.local/state/agent-company/hq.config.json` דורס ברירות מחדל (פורט, טיימרים, RSS לנוסחת הקיבולת, פקודת ה-launch של shift-host). למשל `{"healthListen": "0.0.0.0:7421"}` פותח listener נוסף שמגיש רק `/health`.
- **הערכים של החברה** (דומיינים, שם המשתמש ב-passkey, חשבונות Claude, טלגרם, dictate, תיקיית העבודה, ייבוא זיכרון) לא בקוד. ברירות המחדל בקוד גנריות, והערכים של hq-host נמצאים ב-`company/hq.config.json`. `scripts/deploy.sh hq` מתקין אותו ל-`~/.local/state/agent-company/hq.config.json` (600) לפני ה-restart, `verify-prod` בודק שהוא זהה, ו-`drift-check` מתריע על סטייה. מי המנהל, ראש הניטור, אזור הזמן והמכונות: `manager`, `monitoring_lead`, `timezone` ו-`machines` ב-`company/org.yaml`. שינוי ערך: PR ל-`company/hq.config.json`, ואז פריסה. לא עורכים את הקובץ בשרת.
- **מסירת טאב (B.9):** hq מאזין גם על `127.0.0.1:7422` (`tab.listen` ב-`hq.config.json`, `null` מכבה) ומגיש שם רק את דף הטלפון (`/h/<token>`, `/ws/<token>`). הבלוק `tab.hq` ב-`deploy/caddy/agent-company.caddy` מחבר אליו את `tab.hq.example.com`. ה-CDP של ה-Chrome המשותף: `tab.cdpUrl` (ברירת מחדל `http://127.0.0.1:9222`). `browser_ask_user` של browser-memory יוצר מסירה דרך `hq.sock`.

## סודות

- אין סודות ב-git וגם לא ב-Caddy. ‏hq בודק כל token בעצמו.
- **`~/.config/agent-company/hq.env`** (הרשאות 600): היום רק `DICTATE_TOKEN`, הטוקן ש-hq שולח ל-dictate-server. הסקריפט כותב אותו מ-`~/projects/dictate-server/server/.env`, ולכן מקור האמת הוא dictate-server.
- **הטוקן של hq** (`~/.local/state/agent-company/api-token`) ומפתח החתימה של האנדרואיד (`~/.local/state/agent-company/android/`) נשארים בשרת.

## בדיקת סטייה (נגה)

`scripts/drift-check.sh` בודק בלי לשנות כלום שהפרודקשן הוא בדיוק מה ש-`deploy.sh` היה בונה מ-`origin/main`:

- ה-checkout נקי ועל `origin/main`.
- hq והאפליקציה רצים על הקוד של main.
- קובצי Caddy תואמים.
- היחידות מקושרות.
- ל-hq.env יש הרשאות 600.
- אין גיבויי Caddyfile ידניים של החברה, ואין שאריות ב-`/var/www/hq-app`.
- הנתיב הסודי הישן לא חזר ל-Caddy, ו-`app-path` לא נשאר.

`agent-company-drift.timer` מריץ אותו כל לילה ב-03:40 (בשעון של השרת), עם `--report`. כל סטייה נכנסת לתיבה של רן מנגה. האוטומציה היא `noga/drift-check` ב-`company/org.yaml`, ואפשר לכבות אותה בלוח. התיקון לסטייה הוא תמיד פריסה מה-repo.

## שלבים מקומיים של החברה

מה ששייך למכונה של חברה מסוימת ולא למנוע נמצא בחברה עצמה, ב-`<COMPANY_HOME>/company/local/`:

- **`deploy-hq.sh`:** אם הוא קיים, `scripts/deploy.sh hq` מריץ אותו אחרי היחידות של המנוע ולפני ה-restart של hq. כישלון בו מכשיל את הפריסה ומחזיר אותה אחורה. השורה האחרונה שלו נכנסת לסיכום.
- **`drift-check.sh`:** אם הוא קיים, `scripts/drift-check.sh` מריץ אותו. כל שורה שהוא מדפיס היא סטייה.

למשל: כלי אישי שרץ על אותה מכונה עם timer משלו, או בדיקה ממכונה אחרת. מה שבתיקייה הזאת עובר עם החברה (גם אחרי הפיצול), לא עם המנוע.

## מה נטען בלי פריסה, ומה מחכה לה

אחרי מיזוג ל-`main` של החברה, hq טוען אותו לבד תוך כמה דקות, בלי restart (`packages/hq/src/contract-reload.ts`, האוטומציה `contract-reload` ב-org.yaml):

- **נטען לבד:** `org.yaml`, האמנות (גם `monitoring`), התיקים, ה-skills והזיכרון. קודם `check:contract` רץ על ה-commit החדש בעותק זמני. אם הוא נכשל, ה-checkout לא זז, hq ממשיך עם הגרסה הקודמת, ובעל האוטומציה מקבל הודעה אחת. הבדיקה היא של המנוע שרץ, ולכן אמנה שצריכה בדיקה חדשה יותר נטענת רק אחרי פריסה של hq. ה-checkout מתקדם רק ב-fast-forward, רק כשהוא נקי ועל `main`, ולא בזמן פריסה (אותה נעילה).
- **מחכה לפריסה של hq:** `company/local/` (סוגי ה-probes וצעדי המכונה) ו-`company/hq.config.json`. הקבצים מגיעים ל-checkout עם השאר, אבל מה שרץ הוא העותק שהפריסה התקינה ב-`~/.local/state/agent-company/deploy/company-installed/` (`scripts/lib/company-installed.sh`). ממנו hq טוען את סוגי ה-probes, ומולו `drift-check`, ‏`verify-prod` ו-`caddy-main.mjs` עובדים. probe שהרשומה החדשה שלו תלויה בסוג שעוד לא נפרס ממשיך לרוץ כמו קודם, גם אחרי restart, וראש הניטור מקבל הודעה.
- **איזה commit בתוקף:** `~/.local/state/agent-company/company-loaded.sha` (מה ש-hq טען) ו-`deploy/company.sha` (מה שהפריסה התקינה). עליהם נשענים חלקי החברה ב-`live:` של האמנה.
- **כיבוי:** המתג `<בעלים>/contract-reload` בלוח. בלי האוטומציה, או לפני הפריסה הראשונה שיוצרת את העותק המותקן, החברה מתקדמת רק בפריסה.
