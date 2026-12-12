# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.6.3] - 2026-12-12

### Fixed

- 修复“文件名正确但下载到的视频不是当前视频”的问题：同一视频只锁定一次下载地址与元数据，轮询不再用新请求覆盖当前视频。
- 播放切换后改为取切换前后最早的未用流，避开抖音预加载的下一个视频。

## [1.6.2] - 2026-12-07

### Changed

- 调试入口默认隐藏；README 整理为面向使用者的说明文档。

## [1.6.1] - 2026-12-07

### Changed

- 插件名改为 Douyin Video Saver。

## [1.6.0] - 2026-12-07

### Changed

- 聚焦抖音；下载状态改为浏览器真实结果，无效地址不再误报成功。

### Removed

- 移除微博页面支持。
