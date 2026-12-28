/**
 * 收集高级预设运行参数，预览步骤并把确认后的执行请求交给预设序列服务。
 */
import { useT } from '../../../i18n';
import Select from '../../shared/Select';
import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'framer-motion';
import { Icon } from '@iconify/react';
import type { Node } from '@xyflow/react';
import type {
  BaseNodeData,
  PresetParameterDefinition,
  PresetParameterValue,
  UserPreset,
} from '../../../types';
import { getNodeTypeConfig } from '../../../types';
import { useAppStore } from '../../../store/useAppStore';
import {
  MAX_PRESET_CONCURRENCY,
  createPresetParameterValues,
  validatePresetParameterValues,
} from '../../../services/presetTemplateService';
import { isAdvancedPreset, runPresetSequence } from '../../../services/presetSequenceService';
import PopupCloseButton from '../../shared/PopupCloseButton';
import { getPresetParameterLabel } from '../../../utils/presetParameterPresentation';

const EMPTY_PARAMETERS: PresetParameterDefinition[] = [];
type RunInputs = ReadonlyMap<string, { parameter: PresetParameterDefinition; value: PresetParameterValue }>;
// 只记在内存中。参数可能在两次执行之间或表单打开时被重新定义。
const lastRunValues = new Map<string, RunInputs>();
const EMPTY_STEPS: NonNullable<UserPreset['advanced']>['steps'] = [];

const runnerPanelVariants = {
  hidden: { opacity: 0, scale: 0.97, y: 12 },
  visible: {
    opacity: 1,
    scale: 1,
    y: 0,
    transition: { type: 'spring' as const, stiffness: 380, damping: 32 },
  },
  exit: { opacity: 0, scale: 0.97, y: 8, transition: { duration: 0.14 } },
};

function sameParameter(a: PresetParameterDefinition, b: PresetParameterDefinition): boolean {
  return a === b || (
    a.id === b.id && a.key === b.key && a.type === b.type && a.label === b.label
    && a.defaultValue === b.defaultValue && !!a.required === !!b.required
    && (a.options === b.options || (
      a.options?.length === b.options?.length
      && !!a.options?.every((option, index) => option === b.options?.[index])
    ))
  );
}

function ParameterInput({
  parameter,
  value,
  onChange,
}: {
  parameter: PresetParameterDefinition;
  value: PresetParameterValue;
  onChange: (value: PresetParameterValue) => void;
}) {
  const t = useT();
  if (parameter.type === 'boolean') {
    return (
      <label className="preset-runner-toggle">
        <input
          type="checkbox"
          checked={value === true}
          onChange={(event) => onChange(event.target.checked)}
        />
        <span className="preset-runner-toggle-track" aria-hidden="true">
          <span />
        </span>
        <span>{t(value === true ? '开启' : '关闭')}</span>
      </label>
    );
  }

  if (parameter.type === 'select') {
    return (
      <Select fixedMenu
        className="min-w-0"
        value={String(value ?? '')}
        onChange={(selectedOptionValue) => onChange(selectedOptionValue)}
      >
        <option value="">{t('请选择')}</option>
        {(parameter.options ?? []).filter(Boolean).map((option) => (
          <option key={option} value={option}>{option}</option>
        ))}
      </Select>
    );
  }

  if (parameter.type === 'textarea') {
    return (
      <textarea
        className="preset-manager-input preset-runner-textarea"
        value={String(value ?? '')}
        placeholder={t('输入{label}', { label: getPresetParameterLabel(parameter, t) })}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  }

  return (
    <input
      className="preset-manager-input"
      type={parameter.type === 'number' ? 'number' : 'text'}
      value={String(value ?? '')}
      placeholder={t('输入{label}', { label: getPresetParameterLabel(parameter, t) })}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

function PresetRunnerContent({
  preset,
  sourceNode,
  onClose,
}: {
  preset: UserPreset;
  sourceNode: Node<BaseNodeData>;
  onClose: () => void;
}) {
  const t = useT();
  const parameters = preset.advanced?.parameters ?? EMPTY_PARAMETERS;
  const steps = preset.advanced?.steps ?? EMPTY_STEPS;
  const isParallel = preset.advanced?.executionMode === 'parallel';
  const [inputs, setInputs] = useState<RunInputs>(() => lastRunValues.get(preset.id) ?? new Map());
  const values = useMemo(() => {
    const current = createPresetParameterValues(parameters);
    for (const parameter of parameters) {
      const input = inputs.get(parameter.key);
      if (input && sameParameter(input.parameter, parameter)) current[parameter.key] = input.value;
    }
    return current;
  }, [inputs, parameters]);
  const showToast = useAppStore((state) => state.showToast);
  const errors = useMemo(
    () => validatePresetParameterValues(
      parameters.map((parameter) => ({ ...parameter, label: getPresetParameterLabel(parameter, t) })),
      values,
      t,
    ),
    [parameters, values, t],
  );

  const handleRun = () => {
    if (errors[0]) {
      showToast(errors[0], 'error');
      return;
    }
    lastRunValues.set(preset.id, new Map(parameters.map((parameter) => [
      parameter.key, { parameter, value: values[parameter.key] },
    ])));
    onClose();
    void runPresetSequence({
      preset,
      sourceNodeId: sourceNode.id,
      values,
    }).then((result) => {
      if (!result.success && result.failedStepIndex === undefined && result.message) {
        useAppStore.getState().showToast(result.message, 'error');
      }
    });
  };

  return (
    <>
      <motion.div
        data-tauri-drag-region
        className="preset-modal-overlay"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        onClick={onClose}
      />
      <div className="preset-modal-wrapper">
        <motion.div
          className="preset-modal preset-runner-modal"
          variants={runnerPanelVariants}
          initial="hidden"
          animate="visible"
          exit="exit"
          role="dialog"
          aria-modal="true"
          aria-labelledby="preset-runner-title"
          onClick={(event) => event.stopPropagation()}
        >
          <header className="preset-runner-header">
            <div className="preset-runner-heading">
              <span className="preset-runner-heading-icon">
                <Icon icon="mdi:playlist-play" width={20} height={20} />
              </span>
              <div>
                <h2 id="preset-runner-title">{preset.name}</h2>
                <p>{t(isParallel ? '将从“{name}”开始按依赖并发执行' : '将从“{name}”开始顺序执行', { name: sourceNode.data.label || sourceNode.id })}</p>
              </div>
            </div>
            <PopupCloseButton onClick={onClose} />
          </header>

          <div className="preset-runner-body">
            {parameters.length > 0 ? (
              <section className="preset-runner-parameters" aria-labelledby="preset-runner-parameters-title">
                <div className="preset-runner-section-heading">
                  <h3 id="preset-runner-parameters-title">{t('运行参数')}</h3>
                  <span>{t('{count} 项必填', { count: parameters.filter((parameter) => parameter.required).length })}</span>
                </div>
                <div className="preset-runner-fields">
                  {parameters.map((parameter) => (
                    <label
                      className={'preset-manager-field' + (parameter.type === 'textarea' ? ' preset-runner-field-wide' : '')}
                      key={parameter.id}
                    >
                      <span className="preset-manager-label">
                        {getPresetParameterLabel(parameter, t)}
                        {parameter.required ? <em>{t('必填')}</em> : null}
                      </span>
                      <ParameterInput
                        parameter={parameter}
                        value={values[parameter.key]}
                        onChange={(value) => setInputs((current) =>
                          new Map(current).set(parameter.key, { parameter, value })
                        )}
                      />
                    </label>
                  ))}
                </div>
              </section>
            ) : null}

            <section className="preset-runner-preview" aria-labelledby="preset-runner-preview-title">
              <div className="preset-runner-section-heading">
                <h3 id="preset-runner-preview-title">{t('执行预览')}</h3>
                <span>{t('{count} 次模型生成', { count: steps.length })}</span>
              </div>
              <p className="ui-hint">{t('执行方式')} · {t(isParallel ? '按依赖并发' : '顺序执行')}</p>
              <div className="preset-runner-step-list">
                {steps.map((step, index) => {
                  const visual = getNodeTypeConfig(step.nodeType);
                  const reference = index === 0 || step.referenceSource === 'source'
                    ? t('触发节点') : t('步骤 {index} 结果', { index });
                  return (
                    <div className="preset-runner-step" key={step.id}>
                      <span className={'preset-runner-step-icon ' + visual.bg + ' ' + visual.color}>
                        <Icon icon={visual.icon} width={16} height={16} />
                      </span>
                      <span className="preset-runner-step-index">{index + 1}</span>
                      <span className="preset-runner-step-name">{step.name}</span>
                      <span className="preset-runner-step-type">
                        {t(getNodeTypeConfig(step.nodeType).label)} · {t('参考：{source}', { source: reference })}
                      </span>
                      {!isParallel && index < steps.length - 1 ? (
                        <Icon className="preset-runner-step-arrow" icon="mdi:arrow-right" width={15} height={15} />
                      ) : null}
                    </div>
                  );
                })}
              </div>
              <div className="preset-runner-notice">
                <Icon icon="mdi:information-outline" width={16} height={16} />
                <span>
                  {isParallel ? (
                    <>
                      {t('最多同时执行 {count} 步，引用上一步结果的步骤会等待前一步成功。', { count: MAX_PRESET_CONCURRENCY })}
                      {' '}{t('失败后不再启动新步骤，已开始的步骤会完成，已有结果会保留。')}
                    </>
                  ) : t('任一步失败后会停止执行；已完成节点和结果会保留。')}
                </span>
              </div>
            </section>
          </div>

          <footer className="preset-modal-actions preset-runner-actions">
            <span>{t('每完成一个节点记录一次生成历史')}</span>
            <div>
              <button type="button" className="preset-modal-btn-secondary" onClick={onClose}>{t('取消')}</button>
              <button
                type="button"
                className="preset-modal-btn-primary"
                disabled={steps.length === 0}
                onClick={handleRun}
              >
                <Icon icon="mdi:play" width={15} height={15} />
                <span>{t('开始执行 {count} 步', { count: steps.length })}</span>
              </button>
            </div>
          </footer>
        </motion.div>
      </div>
    </>
  );
}

export default function PresetRunnerDialog() {
  const request = useAppStore((state) => state.presetRunRequest);
  const preset = useAppStore((state) => (
    request ? state.userPresets.find((item) => item.id === request.presetId) : undefined
  ));
  const sourceNode = useAppStore((state) => (
    request ? state.nodes.find((node) => node.id === request.sourceNodeId) as Node<BaseNodeData> | undefined : undefined
  ));
  const setPresetRunRequest = useAppStore((state) => state.setPresetRunRequest);
  const close = () => setPresetRunRequest(null);

  useEffect(() => {
    if (request && (!preset || !sourceNode || !isAdvancedPreset(preset))) {
      setPresetRunRequest(null);
    }
  }, [preset, request, setPresetRunRequest, sourceNode]);

  return createPortal(
    <AnimatePresence>
      {request && preset && sourceNode && isAdvancedPreset(preset) ? (
        <PresetRunnerContent
          key={request.presetId + ':' + request.sourceNodeId}
          preset={preset}
          sourceNode={sourceNode}
          onClose={close}
        />
      ) : null}
    </AnimatePresence>,
    document.body,
  );
}
