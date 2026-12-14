import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/preact';
import { App } from '../src/main';

describe('web scaffold', () => {
  it('renders application root', () => {
    const { container } = render(<App />);
    expect(container.textContent).toContain('local-llm-monitor');
  });
});
