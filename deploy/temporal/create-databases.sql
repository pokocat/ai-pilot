-- 军师 · Temporal 用的角色和两个库（docs/ADVISOR_RUNTIME_DEPLOYMENT.md §2）。
-- 用 RDS 的管理账号（不是超级用户，有 CREATEDB / CREATEROLE）连 postgres 库跑一次：
--   psql "host=<RDS> port=5432 dbname=postgres user=<管理账号> sslmode=require" \
--        -v ON_ERROR_STOP=1 -v temporal_password="'<强密码>'" -f deploy/temporal/create-databases.sql
-- 只建 Temporal 自己的东西，不碰 junshi_prod 和 junshi_app。表由 temporal-sql-tool 以 junshi_temporal（库的属主）身份建，
-- 可见性库要的扩展 btree_gin 是 PG 的「受信任扩展」，库属主自己就能建，不需要超级用户（2026-12-11 在 PG 18.6 上实测）。
-- 连接上限 50：Temporal 四个服务各一份连接池，主库每份 8、可见性库每份 2，最多 40，留 10 条给建表工具和排查。
CREATE ROLE junshi_temporal LOGIN PASSWORD :temporal_password CONNECTION LIMIT 50;
-- PG 16 起，管理账号要能 SET ROLE 到这个角色，才能把库的属主设成它。
GRANT junshi_temporal TO CURRENT_USER WITH SET TRUE;
CREATE DATABASE junshi_temporal OWNER junshi_temporal ENCODING 'UTF8' TEMPLATE template0;
CREATE DATABASE junshi_temporal_visibility OWNER junshi_temporal ENCODING 'UTF8' TEMPLATE template0;
REVOKE ALL ON DATABASE junshi_temporal FROM PUBLIC;
REVOKE ALL ON DATABASE junshi_temporal_visibility FROM PUBLIC;
