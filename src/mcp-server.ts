#!/usr/bin/env node
/**
 * WorkBuddy Trae Bridge — 纯 stdio MCP 服务器入口。
 * 共享实现在 bridge-core.ts。
 */

import { startStdio } from './bridge-core.ts'

startStdio()
