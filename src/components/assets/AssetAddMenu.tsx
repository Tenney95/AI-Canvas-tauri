import { useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { t } from '../../i18n';
import { fadeFast, springSmooth } from '../../utils/motion';

interface AssetAddMenuProps {
  open: boolean;
  setOpen: Dispatch<SetStateAction<boolean>>;
  disabled: boolean;
  buttonClassName: string;
  onAddFiles: () => void;
  onAddFolder: () => void;
}

export default function AssetAddMenu({
  open, setOpen, disabled, buttonClassName, onAddFiles, onAddFolder,
}: AssetAddMenuProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open, setOpen]);

  return (
    <div className="assets-add-wrap" ref={wrapRef}>
      <motion.button
        type="button" className={buttonClassName} disabled={disabled}
        onClick={() => setOpen((value) => !value)}
        whileHover={{ scale: 1.03 }} whileTap={{ scale: 0.97 }}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
          <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
        </svg>
        {t('添加')}
      </motion.button>
      <AnimatePresence>
        {open && (
          <motion.div
            className="assets-add-menu"
            initial={{ opacity: 0, y: -6, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -6, scale: 0.96, transition: fadeFast }}
            transition={springSmooth}
          >
            <button type="button" onClick={onAddFiles}>{t('📄 添加文件')}</button>
            <button type="button" onClick={onAddFolder}>{t('📁 添加文件夹')}</button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
