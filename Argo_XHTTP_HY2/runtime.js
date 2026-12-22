"use strict";

const fs = require("node:fs");
const path = require("node:path");

// 检查 ELF 头和动态依赖，无需安装 file、ldd 或 binutils。
function checkRuntime(bin, arch = process.arch, name = Buffer.isBuffer(bin) ? "程序" : path.basename(bin)) {
  const fd = Buffer.isBuffer(bin) ? null : fs.openSync(bin, "r");
  const invalid = () => new Error(`${name} 不是有效的 Linux ${arch} ELF 文件`);
  function read(offset, size) {
    if (!Number.isSafeInteger(offset)) throw invalid();
    if (fd === null) {
      if (offset + size > bin.length) throw invalid();
      return bin.subarray(offset, offset + size);
    }
    const data = Buffer.alloc(size);
    if (fs.readSync(fd, data, 0, size, offset) !== size) throw invalid();
    return data;
  }
  try {
    const header = read(0, 64);
    const machine = { x64: 62, arm64: 183 }[arch];
    if (header.readUInt32BE(0) !== 0x7f454c46 || header[4] !== 2 || header[5] !== 1 ||
        header.readUInt16LE(18) !== machine || ![2, 3].includes(header.readUInt16LE(16))) throw invalid();
    const offset = Number(header.readBigUInt64LE(32));
    const count = header.readUInt16LE(56);
    if (header.readUInt16LE(54) !== 56 || !count || count > 1024) throw invalid();
    const entries = read(offset, count * 56);
    let dynamic;
    let interpreter;
    for (let i = 0; i < entries.length; i += 56) {
      const type = entries.readUInt32LE(i);
      if (type === 2) { // PT_DYNAMIC
        const size = Number(entries.readBigUInt64LE(i + 32));
        if (!size || size > 65536 || size % 16 || dynamic) throw invalid();
        dynamic = read(Number(entries.readBigUInt64LE(i + 8)), size);
      }
      if (type !== 3) continue; // PT_INTERP
      const size = Number(entries.readBigUInt64LE(i + 32));
      if (size < 2 || size > 4096 || interpreter) throw invalid();
      interpreter = read(Number(entries.readBigUInt64LE(i + 8)), size).toString().replace(/\0$/, "");
    }
    if (!interpreter) {
      if (!dynamic) return "static";
      // 静态 PIE（例如 Ferron musl）有重定位表，但没有外部依赖。
      for (let i = 0; i < dynamic.length; i += 16) {
        const tag = dynamic.readBigUInt64LE(i);
        if (tag === 0n) return "static"; // DT_NULL
        if (tag === 1n) throw invalid(); // DT_NEEDED
      }
      throw invalid();
    }
    const loader = arch === "arm64" ? "aarch64" : "x86_64";
    if (interpreter !== `/lib/ld-musl-${loader}.so.1`) {
      throw new Error(`${name} 仅支持静态或 musl 构建，检测到 ${interpreter || "未知动态链接方式"}`);
    }
    if (!fs.existsSync(interpreter)) throw new Error(`${name} 需要 musl 加载器 ${interpreter}，请使用 musl 环境或静态构建`);
    return "musl";
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

module.exports = { checkRuntime };
