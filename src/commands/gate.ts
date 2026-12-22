import { readFile } from 'node:fs/promises';
import { style } from '../output.js';
import type { MigraguardConfig } from '../config.js';
import { createDb, safeGetAllRecords } from '../db.js';
import { deriveAllGroupStates, GROUP_STATE_NAMES } from '../group-state.js';
import type { GroupState, GroupStateName } from '../group-state.js';

export interface GateContract {
  required: string[];
  forbidden: string[];
}

export interface GateResult {
  pass: boolean;
  reasons: string[];
  groupStates: GroupState[];
}

export interface GateOptions {
  required?: string[];
  forbidden?: string[];
  contractFile?: string;
}

export async function commandGate(
  config: MigraguardConfig,
  options: GateOptions,
): Promise<GateResult> {
  let contract: GateContract;

  if (options.contractFile) {
    contract = parseContractFile(await readFile(options.contractFile, 'utf-8'), options.contractFile);
  } else {
    contract = {
      required: options.required ?? [],
      forbidden: options.forbidden ?? [],
    };
  }

  const db = createDb(config);

  try {
    await db.connect();

    const allRecords = await safeGetAllRecords(db);
    const groupStates = deriveAllGroupStates(allRecords);
    const reasons: string[] = [];

    for (const req of contract.required) {
      if (!evaluateCondition(groupStates, req)) {
        reasons.push(`Required condition not met: ${req}`);
      }
    }

    for (const forbid of contract.forbidden) {
      if (evaluateCondition(groupStates, forbid)) {
        reasons.push(`Forbidden condition present: ${forbid}`);
      }
    }

    const pass = reasons.length === 0;

    if (pass) {
      console.log(style.green('Gate: PASS'));
    } else {
      console.error(style.red('Gate: FAIL'));
      for (const reason of reasons) {
        console.error(style.red(`  - ${reason}`));
      }
    }

    return { pass, reasons, groupStates };
  } finally {
    await db.close();
  }
}

/** Reads the two condition lists. The file may hold other keys, such as those of a stack.json. */
function parseContractFile(content: string, path: string): GateContract {
  const parsed = JSON.parse(content) as Record<string, unknown> | null;
  const read = (key: string): string[] | undefined => {
    const value = parsed?.[key];
    if (value === undefined) return undefined;
    if (Array.isArray(value) && value.every((v) => typeof v === 'string')) return value;
    throw new Error(`Invalid contract file ${path}: ${key} must be an array of conditions.`);
  };
  const required = read('requiredSchemaState');
  const forbidden = read('forbiddenSchemaState');
  if (!required && !forbidden) {
    throw new Error(
      `Invalid contract file ${path}: it has neither requiredSchemaState nor forbiddenSchemaState, so nothing would be checked.`,
    );
  }
  return { required: required ?? [], forbidden: forbidden ?? [] };
}

function evaluateCondition(groupStates: GroupState[], condition: string): boolean {
  const match = condition.match(/^group:([^.]+)\.(.+)$/);
  const requiredState = GROUP_STATE_NAMES.find((name) => name === match?.[2]);
  if (!match || !requiredState) {
    throw new Error(
      `Invalid gate condition: "${condition}". Use group:<name>.<state> with state one of ${GROUP_STATE_NAMES.join(', ')}.`,
    );
  }

  const groupNamePart = match[1];

  const gs = groupStates.find((s) => {
    const shortName = extractShortName(s.groupName);
    return s.groupName === groupNamePart || shortName === groupNamePart;
  });

  if (!gs) return false;

  return matchesState(gs.state, requiredState);
}

function extractShortName(groupName: string): string {
  const match = groupName.match(/__(.+)$/);
  return match ? match[1] : groupName;
}

function matchesState(currentState: GroupStateName, targetState: GroupStateName): boolean {
  if (currentState === targetState) return true;

  const stateOrder: GroupStateName[] = [
    'not_applied',
    'expand_applied',
    'backfill_running',
    'backfill_completed',
    'switch_applied',
    'contract_ready',
    'contract_completed',
  ];

  const currentIdx = stateOrder.indexOf(currentState);
  const targetIdx = stateOrder.indexOf(targetState);

  if (currentIdx === -1 || targetIdx === -1) return false;
  return currentIdx >= targetIdx;
}
