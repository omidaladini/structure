import { z } from 'zod';
const path = z.string().max(2048).default('.');
const glob = z.string().min(1).max(256).optional();
const cursor = z.string().max(4096).optional();
const page = z.number().int().min(1).max(100).default(30);
const ref = z.string().min(1).max(200).regex(/^[A-Za-z0-9_][A-Za-z0-9_.\/-]*$/).refine(v=>!v.includes('..'));
export const treeQuery = z.object({path,depth:z.number().int().min(1).max(12).default(2),glob,cursor,page_size:page}).strict();
export const fileSchemas = {
  list_tree:z.object({path:z.string().max(2048).optional(),depth:z.number().int().min(1).max(12).optional(),glob,cursor,page_size:z.number().int().min(1).max(100).optional(),requests:z.array(treeQuery).min(1).max(5).optional()}).strict().refine(v=>!v.requests||Object.keys(v).every(k=>k==='requests'), 'Use either requests or individual tree parameters'),
  read_file:z.object({path:z.string().min(1).max(2048),start_line:z.number().int().min(1).max(100000000).optional(),end_line:z.number().int().min(1).max(100000000).optional(),tail_lines:z.number().int().min(1).max(10000).optional(),cursor,page_size:z.number().int().min(1).max(500).default(200)}).strict()
    .refine(v=>v.tail_lines===undefined||(v.start_line===undefined&&v.end_line===undefined),'tail_lines cannot be combined with a line range')
    .refine(v=>v.end_line===undefined||v.end_line>=(v.start_line??1),'end_line must follow start_line'),
  search_files:z.object({query:z.string().min(1).max(1024),path,glob,regex:z.boolean().default(false),context_lines:z.number().int().min(0).max(5).default(0),cursor,page_size:page}).strict(),
  git_diff:z.object({repo_path:path,path,glob,base:ref.default('HEAD'),target:ref.optional(),context_lines:z.number().int().min(0).max(10).default(3),cursor,page_size:z.number().int().min(1).max(50).default(10)}).strict(),
  git_log:z.object({repo_path:path,ref:ref.default('HEAD'),since:ref.optional(),cursor,page_size:page}).strict(),
};
export type FileOperation = keyof typeof fileSchemas;
export const isFileOperation = (op:string):op is FileOperation => Object.hasOwn(fileSchemas,op);
export const fileDescriptions:Record<FileOperation,string> = {
  list_tree:'List a compact project-relative directory tree with types, byte sizes and modification times. Git-ignored and sensitive paths are excluded. Use requests for up to five independent queries in one call. Follow next_cursor with identical parameters; depth limits and scan limits are explicit.',
  read_file:'Read numbered UTF-8 text lines in this project. Supports inclusive start_line/end_line or tail_lines, with pagination. Refuses ignored files, binary data, symlinks and special files. Changed files invalidate cursors. Maximum scanned file size: 64 MiB.',
  search_files:'Search visible UTF-8 project files, including nested repositories. Literal query by default; regex=true uses JavaScript regular expressions in a time-limited worker. Returns matching numbered lines and optional context_lines. Follow next_cursor; inspect truncation and skipped-file counts.',
  git_diff:'Review visible text changes in a repository inside the project. base defaults to HEAD; omit target to compare with current working files (including untracked files), or set a commit/ref. repo_path selects a nested repository. Current and compared commits\' ignore rules apply. Returns checkpoint hashes, paginated patch chunks and explicit omissions; no hooks or filters run.',
  git_log:'Read paginated first-parent commit history for a project repository, with hashes, author names, dates, messages and parents. repo_path selects a nested repository. since stops before a prior inspection commit. Save head as a checkpoint for git_diff. No patches or file contents are returned.',
};
