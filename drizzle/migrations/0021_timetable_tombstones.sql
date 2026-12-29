-- 课表删除墓碑：事件被删后 id 不可被他人复活夺权（僵尸客户端重放/预抢占）。
-- 只有删除者本人或管理员可以同 id 重建；管理员删除的种子/共享事件普通用户不可复活。
CREATE TABLE IF NOT EXISTS timetable_tombstones (
  id TEXT PRIMARY KEY NOT NULL,
  deleted_by_id INTEGER NOT NULL,
  deleted_at INTEGER NOT NULL
);
