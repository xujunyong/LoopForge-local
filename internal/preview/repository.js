// repository.js —— 对应 Go 文件：internal/preview/repository.go
//
// 文件作用与职责边界：
// 定义预览服务所需的持久化仓储接口契约（`Repository` 与 `BlobRepository`），
// 由 `internal/repo` 的 `Store` 实现，从而将 GORM 与数据库驱动与仅需 `ArchiveDir` 的 `agentflow-runner` 解耦。
//
// Go 与 JS 语法差异说明：
// - Go 接口在纯 JS 中无运行时声明，以 JSDoc `@typedef` 完整保留全部方法签名以供对照阅读。

"use strict";

/**
 * 内容寻址预览归档二进制块仓储契约（对应 Go `BlobRepository` 接口）。
 *
 * @typedef {Object} BlobRepository
 * @property {function(string, Buffer): void} PutPreviewBlob 按 SHA-256 写入预览归档二进制块。
 * @property {function(string): [Buffer | null, number, boolean]} PreviewBlob 按 SHA-256 读取归档块、字节大小与是否存在标志。
 * @property {function(string): void} DeletePreviewBlob 按 SHA-256 删除预览归档块。
 */

/**
 * 预览服务所需的完整持久化仓储契约（对应 Go `Repository` 接口，嵌入 `BlobRepository`）。
 *
 * @typedef {BlobRepository & {
 *   PutPreview: function(Object): void,
 *   ClaimPreviewArchive: function(string, Date, Date): [Object, boolean],
 *   MarkPreviewReadyIfArchiving: function(Object): boolean,
 *   FailPreviewIfOpen: function(string, string, Date): boolean,
 *   Preview: function(string): [Object, boolean],
 *   PreviewByRun: function(string): [Object, boolean],
 *   PreviewsByStatus: function(string): Array<Object>,
 *   ExpiredReadyPreviews: function(Date): Array<Object>,
 *   MarkPreviewAccessed: function(string, Date): void,
 *   UpdatePreviewBackendURL: function(string, string): void,
 *   SetRunWorkspaceCleanupHold: function(string, Date): void,
 *   ClearRunWorkspaceCleanupHold: function(string): void,
 *   PutPreviewSession: function(Object): void,
 *   PreviewSessionByTokenHash: function(string): [Object, boolean],
 *   RevokePreviewSession: function(string, Date): void,
 *   TouchPreviewSession: function(string, Date, Date): void,
 *   DeletePreview: function(string): void,
 *   CountReadyStorageKey: function(string): number,
 *   Run: function(string): [Object, boolean]
 * }} Repository
 */

module.exports = {};
