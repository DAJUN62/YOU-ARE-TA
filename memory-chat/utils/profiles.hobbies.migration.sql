-- profiles 表新增兴趣爱好列（可回放，重复执行安全）
-- 背景：资料页采集年龄/性别/兴趣；hobbies 以 JSON 数组字符串存单列，避免再建关联表。
-- 权限：该列随表继承既有 GRANT 与 RLS 策略 messages/profiles_owner_all，无需额外授权。

ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS hobbies TEXT;
