// scripts/changelog.mjs 的类型, 给 test/ 和前端引用
export type Kind = 'feat' | 'improve' | 'fix';
export interface Item { kind: Kind; text: string; area?: string; refs: number[]; sha: string }
export interface Release { version: string; date: string; commit: string; items: Item[] }
export interface Current { version: string; commit: string; date: string; builtAt: string; repo?: string }
export interface Changelog { current: Current; releases: Release[] }
export interface Commit { sha: string; date: string; subject: string; body: string }
export interface Notes {
  releases?: Record<string, string>;
  items?: Record<string, string | null | { text?: string; kind?: Kind; area?: string }>;
}
export function parseLog(raw: string): Commit[];
export function parseSubject(subject: string, body?: string): { type: string | null; scope: string | null; breaking: boolean; text: string; refs: number[] };
export function bump(version: number[], p: { type: string | null; breaking: boolean }): number[] | null;
export function buildChangelog(commits: Commit[], notes?: Notes, meta?: { repo?: string; builtAt?: string }): Changelog;
export function toMarkdown(log: Changelog): string;
export function generate(cwd?: string): Changelog;
export function writeOut(dir: string, log?: Changelog): Changelog;
