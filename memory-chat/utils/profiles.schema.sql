-- 用户注册资料表：profiles
-- 一个用户一行，owner_id 由服务端默认值 auth.uid() 填充，前端不传；RLS 保证只能读自己的。
-- 需要在 WorkBuddy 云服务的数据库里执行本脚本（与 conversations/messages/memories 同库）。

CREATE TABLE IF NOT EXISTS profiles (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_id TEXT NOT NULL DEFAULT auth.uid(),
  age INTEGER NOT NULL,
  gender TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON profiles TO authenticated, anon;

DROP POLICY IF EXISTS profiles_owner_all ON profiles;
CREATE POLICY profiles_owner_all ON profiles
  FOR ALL
  USING (owner_id = auth.uid())
  WITH CHECK (owner_id = auth.uid());

-- 前端读写契约（见 utils/store.js）：
--   getProfile()            → 取 updated_at 最新的一行
--   saveProfile(age, gender)→ 有行则 update，无行则 insert
-- 年龄/性别的合法性在小程序端 utils/registration.js 已校验；
-- 如需服务端二次校验，可再加 CHECK 约束（示例，按需启用）：
--   ALTER TABLE profiles ADD CONSTRAINT profiles_age_range CHECK (age BETWEEN 3 AND 120);
