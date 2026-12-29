# pdf-sign-server — קישור אישי ומעקב לאפליקציית חתימת PDF

שרת קטן (Node, בלי תלויות) שמוסיף לאפליקציה החיה
https://moshikoomg.github.io/pdf-sign/ את מה שחסר לה:

- כפתור אחד **«שלח לצד השני»** → נוצר קישור אישי, מעבירים אותו בוואטסאפ/רושמים טלפון.
- **מעקב**: צד אחד מלא, השני בטיפול (כתום) → נפתח → הושלם (ירוק).
- כשהצד השני מילא: **הורדת PDF חתום** או **שליחה למייל**.

האפליקציה עצמה לא משתנה ולא זזה מ־GitHub Pages — השרת רק שומר את הטופס ויודע מה קרה איתו.

## API

| פעולה | בקשה | תשובה |
|---|---|---|
| שלח לצד השני | `POST /api/forms` גוף: `{pack, toPhone?, toEmail?, title?}` | `{id, link, ownerToken, status:"sent", tracking}` |
| הצד השני פותח | `GET /api/forms/:id` | `{id, status:"opened", pack}` (מסמן נפתח) |
| הצד השני סיים | `POST /api/forms/:id/complete` גוף: `{pack, signedPdfBase64}` | `{status:"completed", color:"green", sideB:"מלא"}` |
| מעקב שולח | `GET /api/forms/:id/status` + כותרת `X-Owner-Token` | `{status, color, sideA:"מלא", sideB:"בטיפול/מלא", message, can_download}` |
| הורדה | `GET /api/forms/:id/download` + `X-Owner-Token` | PDF חתום (או pack JSON אם לא נשלח PDF) |
| שליחה למייל | `POST /api/forms/:id/email` + `X-Owner-Token`, גוף `{to}` | `{ok:true}` (דורש `RESEND_API_KEY`) |
| קישור להרבה אנשים | `POST /api/forms` עם `mode:"many"` | תבנית + קישור אחד; כל פתיחה יוצרת עותק ילד נפרד (`GET` מחזיר את `id` הילד ו־`templateId`), השלמת ילד לא נוגעת באחרים, ו־`status` של התבנית מחזיר `children` + `summary` |

`pack` הוא בדיוק אובייקט ה־pack של האפליקציה:
`{app:"vrk-pdf", version:2, name, docId, pdfBase64, fields, confirmed, meta}`.
הקישור האישי הוא `APP_URL?form=<id>`; האפליקציה צריכה לטעון `GET /api/forms/<id>`
כשיש `?form=` בכתובת, ולשלוח `complete` בסיום החתימה.

## הרצה מקומית ובדיקה

```bash
node server.js          # http://localhost:8787
bash test.sh            # בדיקת זרימה מלאה עם curl
```

בלי Supabase השרת שומר לקובץ `data/forms.json` ומדפיס אזהרה — **דמו בלבד**:
ב־Vercel מערכת הקבצים זמנית והנתונים יאבדו. לפריסה אמיתית חייב Supabase.

## פריסה (לא בוצעה — צעדים ידניים)

1. **Supabase**: להעיר/ליצור פרויקט → SQL Editor → להריץ את `supabase.sql`.
   מ־Project Settings → API לקחת `SUPABASE_URL` ו־`SUPABASE_SERVICE_ROLE_KEY`
   (service-role בלבד בשרת, לעולם לא באפליקציה).
2. **Vercel**: פרויקט חדש מהתיקייה הזו (או `vercel deploy` מתוכה).
   משתני סביבה: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`,
   אופציונלי: `APP_URL`, `CORS_ORIGIN=https://moshikoomg.github.io`,
   `RESEND_API_KEY` + `EMAIL_FROM` לשליחה למייל.
3. **חיבור האפליקציה** (עריכת artifact `vrk-pdf`, לא קבצים ישירות):
   כפתור «שלח לצד השני» → `POST` לשרת → הצגת קישור + מעקב עם `ownerToken`
   שמור במכשיר; פתיחת `?form=<id>` → טעינת pack; סיום → `complete`.

## אבטחה

- `id` אקראי 128-bit הוא סוד הקישור; `ownerToken` נדרש למעקב/הורדה/מייל.
- RLS מופעל בלי policies ציבוריות; רק השרת (service-role) ניגש לטבלה.
- מגבלת גוף 15MB. אין שליחת וואטסאפ מהשרת — הקישור מועבר ידנית/בוואטסאפ של השולח.
