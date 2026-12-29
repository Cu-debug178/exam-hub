// 旧导入路径与客户端共用同一套默认值和校验逻辑，避免新增偏好在同步时丢失。
export { defaultFilter, deserializeFilter, validateFilterConfig } from '../../shared/sync-filter';
