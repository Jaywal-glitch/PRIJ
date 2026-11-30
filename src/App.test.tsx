import { render, screen } from '@testing-library/react';
import App from './App';
import { classifyRequest, detectWakeWord, extractCommandFromWakeWord, normalizeWakeTranscript } from './intent';
import SafeMarkdown from './components/SafeMarkdown';

describe('PRIJ app', () => {
  it('renders the command center heading and primary actions', () => {
    render(<App />);

    expect(screen.getByRole('heading', { name: 'PRIJ' })).toBeInTheDocument();
    expect(screen.getByText('Activate PRIJ to begin.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'ACTIVATE PRIJ' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'SKIP INTRODUCTION' })).toBeInTheDocument();
    expect(screen.getByText('GLOBAL TECH PULSE · TOP 10')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'SCOUT MORE NEWS' })).toBeInTheDocument();
  });

  it('classifies current-news and AI queries reliably', () => {
    expect(classifyRequest("What's new in AI?")).toBe('current-news');
    expect(classifyRequest("What's new?")).toBe('current-news');
    expect(classifyRequest('What happened in AI today?')).toBe('current-news');
    expect(classifyRequest('Explain AI')).toBe('general-knowledge');
    expect(classifyRequest('Compare OpenAI and Google')).toBe('comparison');
    expect(classifyRequest('How does backpropagation work?')).toBe('general-knowledge');
  });

  it('recognizes PRIJ wake phrases and extracts a combined command', () => {
    expect(detectWakeWord('PRIJ')).toBe(true);
    expect(detectWakeWord('Hey PRIJ')).toBe(true);
    expect(detectWakeWord('P R I J')).toBe(true);
    expect(detectWakeWord('Hey, can you help me?')).toBe(false);
    expect(normalizeWakeTranscript('PRIJ, what happened in AI today?')).toContain('prij, what happened in ai today');
    expect(extractCommandFromWakeWord('Hey PRIJ, what happened in AI today?')).toBe('what happened in ai today');
    expect(extractCommandFromWakeWord('P R I J')).toBe('');
  });

  it('safely renders markdown formatting without dangerouslySetInnerHTML', () => {
    const content = `### Overview\nThis is **important**.\n- Item 1\n- Item 2\n\`\`\`js\nconst x = 42;\n\`\`\`\nCheck [link](https://example.com).`;
    const { container } = render(<SafeMarkdown content={content} />);

    expect(screen.getByRole('heading', { level: 4 })).toHaveTextContent('Overview');
    expect(screen.getByText('important')).toBeInTheDocument();
    expect(screen.getByText('Item 1')).toBeInTheDocument();
    expect(screen.getByText('Item 2')).toBeInTheDocument();
    expect(container.querySelector('code')).toHaveTextContent('const x = 42;');
    const link = screen.getByRole('link', { name: 'link' });
    expect(link).toHaveAttribute('href', 'https://example.com');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });
});
