import React from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from 'lucide-react';
import './DiffReviewControls.css';

interface DiffReviewControlsProps {
  index: number;
  total: number;
  onNavigate: (direction: 'previous' | 'next') => void;
  onNavigateFile?: (direction: 'previous' | 'next') => void;
}

/** Pure rendering and interaction for Worker-computed Git review indexes. */
export const DiffReviewControls: React.FC<DiffReviewControlsProps> = ({
  index,
  total,
  onNavigate,
  onNavigateFile,
}) => (
  <div className="diff-review-controls" role="group" aria-label="代码变更导航">
    <button
      type="button"
      onClick={() => onNavigate('previous')}
      disabled={total === 0}
      aria-label="上一处变更"
      title="上一处变更 (Ctrl+Alt+↑)"
    ><ChevronUp size={12} /></button>
    <span className="diff-review-position" data-testid="diff-review-position" aria-live="polite">
      {total === 0 ? '0 / 0' : `${index + 1} / ${total}`}
    </span>
    <button
      type="button"
      onClick={() => onNavigate('next')}
      disabled={total === 0}
      aria-label="下一处变更"
      title="下一处变更 (Ctrl+Alt+↓)"
    ><ChevronDown size={12} /></button>
    {onNavigateFile && <span className="diff-review-divider" aria-hidden="true" />}
    {onNavigateFile && (
      <>
        <button
          type="button"
          onClick={() => onNavigateFile('previous')}
          aria-label="上一个变更文件"
          title="上一个变更文件 (Ctrl+Alt+←)"
        ><ChevronLeft size={12} /></button>
        <button
          type="button"
          onClick={() => onNavigateFile('next')}
          aria-label="下一个变更文件"
          title="下一个变更文件 (Ctrl+Alt+→)"
        ><ChevronRight size={12} /></button>
      </>
    )}
  </div>
);
