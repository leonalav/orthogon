import React, { useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import {
  getAllSelectedModels,
  type ModelRef,
  type OrchestratorModelBindings,
  type OrthogonalisConfig,
  type PlanModelBindings,
  parseModeModelBindingsConfig,
} from '../../core/config.js';
import {
  getModeRolesMetadata,
  resolveModelAlias,
} from '../../core/orchestrator/configGate.js';
import type { RunMode } from '../../core/orchestrator/schema.js';
import { HeaderBar } from '../components/HeaderBar.js';
import { applyTextKey, EMPTY_TEXT_STATE, type TextEditState } from '../components/textEdit.js';
import { THEME } from '../theme.js';

export interface ModeConfigWizardScreenProps {
  mode: RunMode;
  config: OrthogonalisConfig;
  hardBlockNotice?: string | null;
  termCols: number;
  termRows: number;
  onSaveBindings: (
    mode: RunMode,
    bindings: OrchestratorModelBindings | PlanModelBindings,
  ) => void;
  onOpenConfigure: () => void;
  onCancel: () => void;
}

export const ModeConfigWizardScreen: React.FC<ModeConfigWizardScreenProps> = ({
  mode,
  config,
  hardBlockNotice = null,
  termCols,
  termRows,
  onSaveBindings,
  onOpenConfigure,
  onCancel,
}) => {
  const roles = useMemo(() => getModeRolesMetadata(mode), [mode]);
  const allModels = useMemo(() => getAllSelectedModels(config), [config]);

  const initialBindings = useMemo(() => {
    const parsed = parseModeModelBindingsConfig(config.modes);
    return mode === 'orchestrator'
      ? { ...parsed.orchestrator.models }
      : { ...parsed.plan.models };
  }, [config.modes, mode]);

  const [draft, setDraft] = useState<Record<string, string | null>>(initialBindings);
  const [roleCursor, setRoleCursor] = useState(0);
  const [pickingRole, setPickingRole] = useState<string | null>(null);
  const [pickerCursor, setPickerCursor] = useState(0);
  const [filterEdit, setFilterEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const filteredModels = useMemo(() => {
    const q = filterEdit.value.trim().toLowerCase();
    if (!q) return allModels;
    return allModels.filter(
      (m) =>
        m.modelId.toLowerCase().includes(q) ||
        m.providerName.toLowerCase().includes(q) ||
        m.key.toLowerCase().includes(q),
    );
  }, [allModels, filterEdit.value]);

  const activeRoleMeta = pickingRole
    ? roles.find((r) => r.role === pickingRole)
    : roles[roleCursor];

  const pickerChoices = useMemo(() => {
    const list: Array<{ kind: 'disable' } | { kind: 'model'; model: ModelRef }> = [];
    if (activeRoleMeta && !activeRoleMeta.required) {
      list.push({ kind: 'disable' });
    }
    for (const m of filteredModels) {
      list.push({ kind: 'model', model: m });
    }
    return list;
  }, [activeRoleMeta, filteredModels]);

  useEffect(() => {
    if (pickerCursor >= pickerChoices.length) {
      setPickerCursor(Math.max(0, pickerChoices.length - 1));
    }
  }, [pickerChoices.length, pickerCursor]);

  const validateDraft = (): string | null => {
    for (const r of roles) {
      const val = draft[r.role];
      if (!val) {
        if (r.required) {
          return `Required role "${r.label}" must be assigned before saving.`;
        }
        continue;
      }
      const res = resolveModelAlias(config, val);
      if (!res.ok) {
        return `Role "${r.label}": ${res.reason}`;
      }
    }
    return null;
  };

  useInput(
    (input, key) => {
      if (pickingRole) {
        if (key.escape) {
          setPickingRole(null);
          setFilterEdit(EMPTY_TEXT_STATE);
          return;
        }
        if (key.upArrow) {
          setPickerCursor((c) => Math.max(0, c - 1));
          return;
        }
        if (key.downArrow) {
          setPickerCursor((c) => Math.min(Math.max(0, pickerChoices.length - 1), c + 1));
          return;
        }
        if (key.return) {
          const chosen = pickerChoices[pickerCursor];
          if (chosen) {
            setDraft((prev) => ({
              ...prev,
              [pickingRole]: chosen.kind === 'disable' ? null : chosen.model.key,
            }));
            setErrorMsg(null);
          }
          setPickingRole(null);
          setFilterEdit(EMPTY_TEXT_STATE);
          return;
        }
        const next = applyTextKey(filterEdit, input, key);
        if (next !== null) {
          setFilterEdit(next);
          setPickerCursor(0);
        }
        return;
      }

      if (key.escape) {
        onCancel();
        return;
      }
      if (input.toLowerCase() === 'c') {
        onOpenConfigure();
        return;
      }
      if (key.upArrow) {
        setRoleCursor((c) => Math.max(0, c - 1));
        return;
      }
      if (key.downArrow) {
        setRoleCursor((c) => Math.min(roles.length - 1, c + 1));
        return;
      }
      if (key.return) {
        const target = roles[roleCursor];
        if (!target) return;
        setPickingRole(target.role);
        setPickerCursor(0);
        setFilterEdit(EMPTY_TEXT_STATE);
        return;
      }
      if (input.toLowerCase() === 's') {
        const err = validateDraft();
        if (err) {
          setErrorMsg(err);
          return;
        }
        onSaveBindings(
          mode,
          draft as unknown as OrchestratorModelBindings | PlanModelBindings,
        );
      }
    },
    { isActive: true },
  );

  const safeCols = Math.max(44, termCols);
  const innerWidth = Math.max(36, safeCols - 4);
  const rule = '─'.repeat(safeCols);

  return (
    <Box flexDirection="column" width={safeCols} height={Math.max(12, termRows - 1)}>
      <HeaderBar
        leftLabel={`/${mode} config`}
        rightLabel={`isolated namespace · ${allModels.length} models`}
        width={safeCols}
      />

      <Box flexGrow={1} flexDirection="column" paddingX={2} paddingY={1} gap={1}>
        {hardBlockNotice ? (
          <Box borderStyle="round" borderColor={THEME.warn} paddingX={1}>
            <Text color={THEME.warn} bold>
              {hardBlockNotice.slice(0, innerWidth - 4)}
            </Text>
          </Box>
        ) : null}

        {allModels.length === 0 ? (
          <Box flexDirection="column" gap={1}>
            <Text color={THEME.err} bold>
              No models selected in /configure yet.
            </Text>
            <Text color={THEME.inkSecondary}>
              Press c to open /configure and select provider models first, or Esc to cancel.
            </Text>
          </Box>
        ) : pickingRole ? (
          <Box flexDirection="column" gap={1}>
            <Text color={THEME.accentBright} bold>
              {`Assign model for ${activeRoleMeta?.label ?? pickingRole} (${activeRoleMeta?.tierHint ?? ''})`}
            </Text>
            <Text color={THEME.inkSecondary}>
              {`Filter: ${filterEdit.value || '(type to fuzzy filter)'}`}
            </Text>
            <Box flexDirection="column">
              {pickerChoices.slice(0, Math.max(4, termRows - 14)).map((ch, idx) => {
                const focused = idx === pickerCursor;
                const label =
                  ch.kind === 'disable'
                    ? '[Disable / None]'
                    : `${ch.model.modelId} (${ch.model.providerName})`;
                return (
                  <Text
                    key={ch.kind === 'disable' ? '__disable' : ch.model.key}
                    color={focused ? THEME.accent : THEME.inkPrimary}
                    bold={focused}
                  >
                    {`${focused ? '›' : ' '} ${label.slice(0, innerWidth - 4)}`}
                  </Text>
                );
              })}
            </Box>
          </Box>
        ) : (
          <Box flexDirection="column" gap={1}>
            <Text color={THEME.inkPrimary} bold>
              {`Role Model Bindings (modes.${mode}.models)`}
            </Text>
            <Box flexDirection="column">
              {roles.map((r, idx) => {
                const focused = idx === roleCursor;
                const assigned = draft[r.role];
                const resolved = assigned ? resolveModelAlias(config, assigned) : null;
                const badge = r.required ? '[req]' : '[opt]';
                const statusColor = !assigned
                  ? r.required
                    ? THEME.warn
                    : THEME.inkMuted
                  : resolved?.ok
                    ? THEME.ok
                    : THEME.err;
                const valLabel = !assigned
                  ? r.required
                    ? '(unassigned)'
                    : '(disabled)'
                  : resolved?.ok
                    ? resolved.binding.modelRef.modelId
                    : `${assigned} (invalid)`;

                return (
                  <Box key={r.role} justifyContent="space-between" width={innerWidth}>
                    <Text color={focused ? THEME.accent : THEME.inkPrimary} bold={focused}>
                      {`${focused ? '›' : ' '} ${r.label} ${badge}`}
                    </Text>
                    <Text color={statusColor}>{valLabel}</Text>
                  </Box>
                );
              })}
            </Box>
            {activeRoleMeta ? (
              <Text color={THEME.inkSecondary}>
                {`${activeRoleMeta.tierHint}: ${activeRoleMeta.description}`.slice(0, innerWidth)}
              </Text>
            ) : null}
          </Box>
        )}

        {errorMsg ? <Text color={THEME.err}>{errorMsg}</Text> : null}
      </Box>

      <Text color={THEME.inkSubtle}>{rule}</Text>
      <Box justifyContent="space-between" width={safeCols} paddingX={1}>
        <Text color={THEME.inkMuted}>
          {pickingRole
            ? '↑/↓: choose · Enter: assign · Esc: back'
            : '↑/↓: role · Enter: pick model · s: save · c: /configure · Esc: cancel'}
        </Text>
        <Text color={THEME.inkSecondary}>{`/${mode} config`}</Text>
      </Box>
    </Box>
  );
};
