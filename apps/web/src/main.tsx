import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from 'react-router/dom';
import { Toaster } from 'sonner';
import { createRouter } from './app/router.tsx';
import { SessionProvider } from './app/session.tsx';
import './i18n/index.ts';
import { createQueryClient } from './lib/query.ts';
import { startTheme, useTheme } from './lib/theme.ts';
import './styles.css';

startTheme();
const queryClient = createQueryClient();
const router = createRouter();

function ThemedToaster() {
  const { theme } = useTheme();
  return <Toaster position="top-center" richColors closeButton theme={theme} />;
}

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <SessionProvider>
          <RouterProvider router={router} />
        </SessionProvider>
        <ThemedToaster />
      </QueryClientProvider>
    </StrictMode>,
  );
}
