import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import starlightBlog from 'starlight-blog';
import react from '@astrojs/react';

export default defineConfig({
  site: 'https://tangkenyi2001.github.io',
  // Same URL shape as the old Docusaurus site: /docs/intro, no trailing slash.
  trailingSlash: 'never',
  build: { format: 'file' },
  redirects: { '/markdown-page': '/' },
  integrations: [
    starlight({
      title: 'Ken',
      logo: { src: './src/assets/avatar.jpg', alt: 'Ken Yi Portfolio' },
      favicon: '/img/favicon.ico',
      customCss: [
        '@fontsource-variable/jetbrains-mono',
        './src/styles/custom.css',
      ],
      components: {
        SocialIcons: './src/components/SocialIcons.astro',
        Footer: './src/components/Footer.astro',
        Header: './src/components/Header.astro',
        Sidebar: './src/components/Sidebar.astro',
      },
      sidebar: [
        { slug: 'docs/intro' },
        { label: 'Portfolio Website', items: [{ autogenerate: { directory: 'docs/portfolio-website' } }] },
        { label: 'vLLM Worker Controller', items: [{ autogenerate: { directory: 'docs/worker-controller' } }] },
        { label: 'Redis in Java', items: [{ autogenerate: { directory: 'docs/redis-java' } }] },
        { label: 'Mentimeter Clone', items: [{ autogenerate: { directory: 'docs/mentimeter' } }] },
      ],
      plugins: [
        starlightBlog({
          navigation: 'none',
          authors: {
            ken: {
              name: 'Tang Ken Yi',
              title: 'SWE Intern @ Apple | Final Year NTU CE',
              url: 'https://www.linkedin.com/in/tang-ken-yi-05629421a/',
              picture: 'https://github.com/tangkenyi2001.png',
            },
          },
        }),
      ],
    }),
    react(),
  ],
});
