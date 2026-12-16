"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/lib/osler/qbank/nbme-mode.ts
var nbme_mode_exports = {};
__export(nbme_mode_exports, {
  NBME_BLOCK_SIZES: () => NBME_BLOCK_SIZES,
  NBME_DEFAULT_BLOCK_SIZE: () => NBME_DEFAULT_BLOCK_SIZE,
  blockForQuestion: () => blockForQuestion,
  blockOfQuestion: () => blockOfQuestion,
  canRevealAnswer: () => canRevealAnswer,
  isBlockComplete: () => isBlockComplete,
  nextBlock: () => nextBlock,
  planNbmeBlocks: () => planNbmeBlocks
});
module.exports = __toCommonJS(nbme_mode_exports);
var NBME_BLOCK_SIZES = [20, 25, 40];
var NBME_DEFAULT_BLOCK_SIZE = 40;
function planNbmeBlocks(total, blockSize = NBME_DEFAULT_BLOCK_SIZE) {
  const count = Math.max(0, Math.floor(total));
  const size = Number.isFinite(blockSize) && blockSize >= 1 ? Math.floor(blockSize) : NBME_DEFAULT_BLOCK_SIZE;
  if (count === 0) return [];
  const blocks = [];
  for (let first = 0, index = 0; first < count; first += size, index += 1) {
    const last = Math.min(first + size, count) - 1;
    blocks.push({ index, first, last, count: last - first + 1 });
  }
  return blocks;
}
function blockOfQuestion(index, blockSize = NBME_DEFAULT_BLOCK_SIZE) {
  if (!Number.isFinite(index) || index < 0) return -1;
  const size = Number.isFinite(blockSize) && blockSize >= 1 ? Math.floor(blockSize) : NBME_DEFAULT_BLOCK_SIZE;
  return Math.floor(index / size);
}
function blockForQuestion(index, total, blockSize = NBME_DEFAULT_BLOCK_SIZE) {
  const blocks = planNbmeBlocks(total, blockSize);
  return blocks.find((block) => index >= block.first && index <= block.last) ?? null;
}
function isBlockComplete(block, answered) {
  return answered >= block.count;
}
function canRevealAnswer(input) {
  return input.blockSubmitted === true;
}
function nextBlock(blocks, current) {
  return blocks.find((block) => block.index === current + 1) ?? null;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  NBME_BLOCK_SIZES,
  NBME_DEFAULT_BLOCK_SIZE,
  blockForQuestion,
  blockOfQuestion,
  canRevealAnswer,
  isBlockComplete,
  nextBlock,
  planNbmeBlocks
});
