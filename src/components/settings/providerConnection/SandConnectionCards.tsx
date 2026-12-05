/** 在同一页配置 Sand AI 的各站点和协议。 */
import { useT } from '../../../i18n';
import type { ApiProviderConfig } from '../../../types';
import type { ProviderDefinition } from '../../../services/ai/providerCatalogService';
import AnimatedButton from '../../shared/AnimatedButton';

interface SandConnectionCardsProps {
  cards: readonly { definition: ProviderDefinition; config?: ApiProviderConfig }[];
  keys: Readonly<Record<string, string>>;
  saving: boolean;
  canSave: boolean;
  error: string;
  onKeyChange: (id: string, value: string) => void;
  onReturnToPicker: () => void;
  onClose: () => void;
  onSave: (savedAt: number) => Promise<void>;
}

export default function SandConnectionCards({
  cards, keys, saving, canSave, error, onKeyChange, onReturnToPicker, onClose, onSave,
}: SandConnectionCardsProps) {
  const t = useT();
  return <>
    <div className="provider-dialog-body" aria-busy={saving}>
      <div className="mb-3 flex justify-end">
        <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" disabled={saving} onClick={onReturnToPicker}>
          {t('更换厂商')}
        </button>
      </div>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {cards.map(({ definition, config }) => (
          <section key={definition.id} className="ui-card min-w-0" aria-label={definition.name}>
            <div className="ui-card__header">
              <h4 className="ui-card__title break-words">{definition.name}</h4>
              <small className="ui-hint ml-auto shrink-0">MAGI-2</small>
            </div>
            <div className="ui-card__body">
              <label className="ui-field block">
                <span className="ui-label">API Key</span>
                <input type="password" className="ui-input w-full" autoComplete="off" disabled={saving}
                  aria-label={`${definition.name} API Key`} placeholder={config?.apiKey?.trim() ? t('API Key 已配置') : 'sk-...'}
                  value={keys[definition.id] ?? ''} onChange={(event) => onKeyChange(definition.id, event.target.value)} />
              </label>
            </div>
          </section>
        ))}
      </div>
      {error && <p role="alert" className="ui-alert ui-alert--danger mt-3">{error}</p>}
    </div>
    <footer className="provider-dialog-footer">
      <div className="ml-auto">
        <AnimatedButton type="button" className="provider-secondary-btn" disabled={saving} onClick={onClose}>{t('取消')}</AnimatedButton>
        <AnimatedButton type="button" className="provider-primary-btn" disabled={saving || !canSave} onClick={() => onSave(Date.now())}>
          {saving ? t('保存中') : t('保存全部分组')}
        </AnimatedButton>
      </div>
    </footer>
  </>;
}
