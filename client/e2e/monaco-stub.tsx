export const loader = {
  config: () => undefined,
  init: () => Promise.resolve({ editor }),
};

export function DiffEditor({ original, modified }: { original: string; modified: string }) {
  return (
    <div data-testid="e2e-diff-editor">
      <pre data-testid="e2e-diff-original">{original}</pre>
      <pre data-testid="e2e-diff-modified">{modified}</pre>
    </div>
  );
}

export const Editor = () => null;

interface StubModel {
  getValue(): string;
  setValue(value: string): void;
  getLanguageId(): string;
  dispose(): void;
}

function createModel(value: string, language: string): StubModel {
  let currentValue = value;
  let currentLanguage = language;
  return {
    getValue: () => currentValue,
    setValue: (next) => { currentValue = next; },
    getLanguageId: () => currentLanguage,
    dispose: () => { currentValue = ''; },
  };
}

export const editor = {
  createModel,
  setModelLanguage: (_model: StubModel, _language: string) => undefined,
  createDiffEditor: (container: HTMLElement) => {
    const original = document.createElement('pre');
    const modified = document.createElement('pre');
    original.dataset.testid = 'e2e-diff-original';
    modified.dataset.testid = 'e2e-diff-modified';
    const wrapper = document.createElement('div');
    wrapper.dataset.testid = 'e2e-diff-editor';
    wrapper.append(original, modified);
    container.appendChild(wrapper);
    let models: { original: StubModel; modified: StubModel } | null = null;
    const render = () => {
      original.textContent = models?.original.getValue() || '';
      modified.textContent = models?.modified.getValue() || '';
    };
    return {
      setModel: (next: typeof models) => { models = next; render(); },
      updateOptions: () => undefined,
      dispose: () => { models = null; wrapper.remove(); },
    };
  },
};
