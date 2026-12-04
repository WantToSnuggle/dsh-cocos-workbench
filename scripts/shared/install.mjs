/**
 * 引擎和 CLI 的路径，供各个 verify 脚本共用。
 *
 * 这些脚本原先各自默认从 `../cocos-cli-main`、`../engine-src` 找，或者写死
 * 一个开发机上的绝对路径。本机实际装在 `D:\DSH-Data\cocos` 下，于是断言
 * `data.engine.path` / `data.cli.path` 一类比较永远红，被当成「环境没配好」
 * 长期忽略——真实失败就是这样被掩盖掉的。
 *
 * 这里改为复用生产代码自己的安装根目录解析（`resolveInstallRoot`）：脚本看到
 * 的路径和插件看到的是同一个答案，不需要人工带环境变量。两个环境变量保留为
 * 显式覆盖手段，用于测试别的安装位置。
 *
 * 这个文件只做路径推导，不探测目录是否存在：`resolveInstallRoot` 自身会
 * 判断，缺失时由被测插件给出它自己的诊断，脚本不该抢先替它下结论。
 */

import { join } from 'node:path'

import { FIXED_CLI_DIR, FIXED_ENGINE_DIR, resolveInstallRoot } from '../../lib/env/install-root.js'

/** 安装根目录，例如 `D:\DSH-Data\cocos`。 */
export const INSTALL_ROOT = resolveInstallRoot()

/** cocos-cli 检出目录。`COCOS_CLI_ROOT` 优先。 */
export const CLI_ROOT = process.env.COCOS_CLI_ROOT ?? join(INSTALL_ROOT.path, FIXED_CLI_DIR)

/** Engine SDK 根目录。`COCOS_ENGINE_ROOT` 优先。 */
export const ENGINE_ROOT = process.env.COCOS_ENGINE_ROOT ?? join(INSTALL_ROOT.path, FIXED_ENGINE_DIR)
