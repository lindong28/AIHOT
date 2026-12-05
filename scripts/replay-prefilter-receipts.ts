import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { PrefilterReplaySnapshot, replayExhaustedPrefilter } from '../packages/backend/src/admin/receipt-recovery.ts';
import { closeDb } from '../packages/backend/src/db.ts';
import { stopBoss } from '../packages/backend/src/jobs/queue.ts';

const {values} = parseArgs({ options:{manifest:{type:'string'},receipt:{type:'string'},apply:{type:'boolean'},note:{type:'string'},'accept-duplicate-charge':{type:'boolean'}} });
try {
  if (!values.manifest) throw new Error('必须提供 --manifest <冻结清单>；单次 --apply 另需 --receipt <ID>');
  const {receipts} = z.object({version:z.literal(1),receipts:z.array(PrefilterReplaySnapshot).min(1)}).parse(JSON.parse(await readFile(values.manifest,'utf8')));
  if (new Set(receipts.map(r=>r.id)).size !== receipts.length) throw new Error('清单中存在重复回执');
  if (values.apply && !values.receipt) throw new Error('每次只可执行一个明确的 --receipt <ID>');
  const selected = values.receipt === undefined ? receipts : receipts.filter(r=>String(r.id)===values.receipt);
  if (!selected.length) throw new Error('指定 ID 不在冻结清单内');
  for (const row of selected) {
    const result = await replayExhaustedPrefilter(row, values.apply ? { note:values.note??'',acceptDuplicateCharge:values['accept-duplicate-charge']===true } : undefined);
    console.log(JSON.stringify({ mode:values.apply?'apply':'preview',...result }));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : '预筛回执处置失败');
  process.exitCode = 1;
} finally { await stopBoss(); await closeDb(); }
