# Smart Homework Alert – Google Apps Script Web App

โครงการนำร่อง: นักเรียนชั้นมัธยมศึกษาปีที่ 2/2 โรงเรียนแก่งคอย ภาคเรียนที่ 2 ปีการศึกษา 2569

## ไฟล์ในชุดโครงการ
- `Code.gs` : ฝั่งเซิร์ฟเวอร์ Google Apps Script (เชื่อมต่อชีตอัตโนมัติ, RBAC, CRUD, QR Token, Telegram Bot API, รายงาน, AuditLog)
- `Index.html` : หน้าเว็บ Responsive UI (KKS Design System: Navy #0E2A47, Blue #2563EB, Orange #FF7417, ฟอนต์ Prompt + Sarabun)
- `Smart_Homework_Alert_M2-2_Database_Template.xlsx` : แม่แบบฐานข้อมูล Google Sheets

## ขั้นตอนการติดตั้งและ Deploy (ไม่ต้องกำหนด SPREADSHEET_ID)
ระบบรองรับการเชื่อมต่อฐานข้อมูลอัตโนมัติ 2 รูปแบบ โดย **ไม่ต้องตั้งค่า `SPREADSHEET_ID` ด้วยตนเอง**:
- **วิธีที่ 1 (แนะนำ — ผูกกับไฟล์ Google Sheet แม่แบบ):**
  1. นำเข้าไฟล์ `Smart_Homework_Alert_M2-2_Database_Template.xlsx` เป็น Google Spreadsheet
  2. จากในไฟล์ Google Sheet ให้เปิด `Extensions > Apps Script`
  3. วางโค้ดฉบับเต็มจาก `Code.gs` และ `Index.html` (ระบบจะใช้ Google Sheet ที่เปิดอยู่ทันทีอัตโนมัติ)
- **วิธีที่ 2 (สร้าง Standalone Script ที่ script.google.com):**
  1. สร้างโปรเจกต์ใหม่ที่ `script.google.com` แล้ววาง `Code.gs` และ `Index.html`
  2. เมื่อรันครั้งแรก ระบบจะสร้างไฟล์ Google Sheet ฐานข้อมูล + ชีตที่ใช้งาน + ค่าตั้งต้นให้อัตโนมัติ

*(หมายเหตุ: หากต้องการระบุชีต ID เฉพาะเจาะจงภายหลัง ยังสามารถใส่ `SPREADSHEET_ID` ใน Script Properties ได้ตามเดิม)*

### ขั้นตอนถัดไป
1. ตั้งค่า **Project Settings > Script Properties** ดังนี้:
   - `ADVISOR_EMAILS` = อีเมลครูที่ปรึกษา (คั่นด้วย comma)
   - `ADMIN_EMAILS` = อีเมลผู้ดูแลระบบ (คั่นด้วย comma)
   - `TELEGRAM_BOT_TOKEN` = Bot Token จาก `@BotFather` (ห้ามใส่ในชีตหรือ HTML)
   - `ADVISOR_INIT_PIN` = (แนะนำ) รหัส PIN เริ่มต้นสำหรับครูที่ปรึกษา/Admin กรณี Deploy แบบ "Anyone"
2. รันฟังก์ชัน `runGasSmokeTest` หนึ่งครั้งจาก Apps Script Editor เพื่ออนุญาตสิทธิ์ (Spreadsheet, External Request, Triggers)
3. กด `Deploy > New deployment > Web app`:
   - Execute as: **Me**
   - Who has access: **Anyone** (จำเป็นเพื่อให้ Telegram Webhook `doPost` และแอดมินห้อง/ครูผู้สอนเข้าใช้งานได้)
4. เข้าสู่ระบบด้วยบทบาท `ADMIN` แล้วไปที่เมนู **ตั้งค่าระบบ & แจ้งเตือน** กด **ตั้งค่า Webhook อัตโนมัติ**
5. **ตั้งค่ากลุ่ม Telegram ผู้ปกครองรวม:**
   - เชิญบอทเข้ากลุ่ม Telegram ผู้ปกครองของห้อง ม.2/2 (หากบอทไม่อ่านคำสั่งในกลุ่ม ให้ตั้ง Privacy Mode ของบอทเป็น Disabled ใน `@BotFather` หรือพิมพ์ `/chatid@ชื่อบอท`)
   - พิมพ์ `/chatid` ในกลุ่ม บอทจะตอบรหัส Group Chat ID (เช่น `-1001234567890`)
   - นำรหัสนั้นมากรอกในช่อง **Telegram Group Chat ID (กลุ่มผู้ปกครอง)** ในหน้าตั้งค่าระบบ (ระบบแจ้งเตือนเข้ากลุ่มรวม Telegram อย่างเดียว) แล้วกดบันทึกและทดสอบส่งข้อความ

## การใช้งานตามบทบาท
1. **ครูที่ปรึกษา (ADVISOR / ADMIN)**: ตั้งค่าห้องเรียน, นำเข้านักเรียน (รักษาเลข 0 นำหน้า), ตรวจสอบ/ยืนยันตารางเรียน, เพิ่มครูและกำหนดรายวิชา (`Subjects`), ตั้งรหัส PIN ให้ครูผู้สอนและแอดมินห้อง, ตั้งค่ากลุ่ม Telegram ผู้ปกครอง, ดู Dashboard และส่งออกรายงาน 3 ประเภทเป็น Excel
2. **แอดมินห้อง (CLASS_LEADER)**: เข้าสู่ระบบด้วยรหัสนักเรียน + PIN, ดูตารางเรียนรายวัน, บันทึก `HOMEWORK` หรือ `NO_HOMEWORK` (ป้องกันบันทึกซ้ำในวันและคาบเดียวกัน)
3. **ครูผู้สอน (TEACHER)**: เข้าสู่ระบบด้วย TeacherID + PIN, เห็นเฉพาะรายวิชาตนเอง, ยืนยันรายการการบ้าน, สร้าง/สแกน QR Code นักเรียน (Token สุ่ม ไม่ฝังเลขประจำตัว) หรือกรอกรหัสอ้างอิงเพื่อยืนยันการส่งงาน (`SUBMITTED`, `LATE`, `EXEMPTED`)
4. **ผู้ปกครอง (ผ่านกลุ่ม Telegram)**: รับแจ้งเตือนการบ้านใหม่/ยืนยันการบ้าน/สรุปการส่งงานรายวิชา/งานค้าง และสรุปประจำวันผ่านกลุ่ม Telegram ของห้องเรียน (พิมพ์ `/summary` ในกลุ่มเพื่อดูสรุปของวันนั้นได้)
