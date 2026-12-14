import { render } from 'preact';
import './styles/theme.css';
import { App } from './App';

export { App };

const root = document.getElementById('app');
if (root) {
  render(<App />, root);
}
