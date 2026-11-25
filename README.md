# BAAC Practice ออนไลน์

เว็บในโฟลเดอร์ `site` ใช้ GitHub Pages เปิดหน้าเว็บ และใช้ Supabase Auth, Postgres, Storage และ Edge Function สำหรับสอบและบันทึกผล โปรแกรม Windows เปิดจาก `Start BAAC Practice.cmd` ในโฟลเดอร์เดิมและใช้ SQLite ในเครื่อง ประวัติในเครื่องกับบนเว็บจะเดินแยกกันหลังย้ายสำเนาครั้งแรก

## เตรียม Supabase

1. สร้างโปรเจกต์ `baac-practice` แยกจากโปรเจกต์อื่น เลือกแผน Free หากองค์กรมีโควตาว่าง
2. เพิ่มบัญชีเจ้าของเว็บใน Authentication → Users โดยใช้อีเมลสมาชิกทีม Supabase หากต้องการใช้อีเมลสำหรับตั้งรหัสผ่านผ่าน SMTP เริ่มต้น แล้วเก็บ UUID ของบัญชีนี้ ตั้งรหัสเริ่มต้นแบบสุ่มและให้เจ้าของตั้งรหัสของตัวเองจากหน้าเว็บ
3. ใช้ Supabase CLI ในโฟลเดอร์นี้ เชื่อมเฉพาะ Project Ref ของโปรเจกต์ BAAC

   ```powershell
   npx.cmd --yes supabase@3.4.0 login
   npx.cmd --yes supabase@3.4.0 link --project-ref $baacProjectRef
   npx.cmd --yes supabase@3.4.0 db push "--remote=$baacProjectRef" --dry-run
   npx.cmd --yes supabase@3.4.0 db push "--remote=$baacProjectRef"
   npx.cmd --yes supabase@3.4.0 config diff "--remote=$baacProjectRef"
   npx.cmd --yes supabase@3.4.0 config push "--remote=$baacProjectRef"
   npx.cmd --yes supabase@3.4.0 secrets set "--remote=$baacProjectRef" "BAAC_OWNER_ID=$baacOwnerId" BAAC_WEB_ORIGIN=https://supaza007.github.io
   npx.cmd --yes supabase@3.4.0 functions deploy baac-api "--remote=$baacProjectRef" --use-api
   ```

   Migration สร้างตารางที่มี Row Level Security และ Storage bucket แบบ private ฟังก์ชันตรวจตัวตนและ UUID เจ้าของทุกครั้งที่เรียกข้อมูล

4. จากโฟลเดอร์นี้ ส่งออก SQLite และภาพไปยังโฟลเดอร์ชั่วคราวนอก Git ป้อน `SUPABASE_SERVICE_ROLE_KEY` ผ่านตัวแปรสภาพแวดล้อมของโปรเซสสำหรับนำเข้าข้อมูล แล้วล้างตัวแปรเมื่อเสร็จ

   ```powershell
   $baacTransfer = Join-Path ([IO.Path]::GetTempPath()) ('baac-transfer-' + [Guid]::NewGuid())
   python -B scripts/transfer_bank.py export --output $baacTransfer
   python -B scripts/transfer_bank.py import --input $baacTransfer --project-ref $baacProjectRef --owner $baacOwnerId
   Remove-Item Env:SUPABASE_SERVICE_ROLE_KEY
   ```

   โปรแกรมนำเข้าใช้ UUID เดิมของผลสอบและข้ามผลที่ปลายทางมีอยู่แล้ว

## เผยแพร่เว็บ

1. ตั้ง `SUPABASE_URL` และ `SUPABASE_PUBLISHABLE_KEY` ในโปรเซสที่บิลด์ โดยใช้ URL และ publishable key จากโปรเจกต์ BAAC
2. รัน `node build-pages.mjs` แล้วคัดลอกไฟล์ที่สร้างทั้ง 6 รายการจาก `dist` ไปที่ `docs` ของสาขา `main` จากนั้นตั้ง GitHub Pages ให้เผยแพร่จาก `main` และ `/docs`
3. เปิดเว็บแล้วเลือกตั้งรหัสผ่านหรือขอลิงก์ใหม่ จากนั้นใช้อีเมลบัญชีเจ้าของ ลิงก์ที่ส่งจาก Supabase จะกลับมาที่เว็บ BAAC เพื่อให้เจ้าของตั้งรหัสผ่านในเบราว์เซอร์
4. เปิดเว็บจากมือถือและคอมพิวเตอร์ด้วยบัญชีเดียวกัน ลองเลือกหมวดและจำนวนข้อ เริ่มจับเวลา ตอบข้อที่ใช้ภาพ ส่งข้อสอบ และตรวจประวัติกับแดชบอร์ดทั้งสองเครื่อง ตรวจตัวเลือกยืนยันสองขั้นของปุ่มล้างประวัติด้วยบัญชีทดสอบก่อนใช้กับประวัติจริง

ไฟล์สาธารณะมีเฉพาะโค้ดและ publishable key ฐานข้อสอบ เฉลย ภาพประกอบ และประวัติอยู่ใน Supabase ส่วนไฟล์ PDF, SQLite และ server key เก็บเป็นข้อมูลส่วนตัว

[การตั้งค่า GitHub Pages](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site) · [การเผยแพร่ Supabase Edge Functions](https://supabase.com/docs/guides/functions/deploy)
