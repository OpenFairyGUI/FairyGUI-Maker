import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

export default defineConfig({
  site: 'https://maker.fairygui.dev',
  integrations: [
    starlight({
      title: 'FairyGUI Maker',
      description:
        '面向 FairyGUI 的 AI 原生本地工作台与 Agent 工具集：桌面端 Studio、设计稿 Hand-off、AI 素材生成、本地 MCP 与原生 Player 发布验收。',
      logo: {
        src: './src/assets/logo.svg',
        alt: 'FairyGUI Maker',
      },
      favicon: '/favicon.svg',
      defaultLocale: 'root',
      locales: {
        root: {
          label: '简体中文',
          lang: 'zh-CN',
        },
        en: {
          label: 'English',
          lang: 'en',
        },
      },
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/OpenFairyGUI/FairyGUI-Maker',
        },
      ],
      editLink: {
        baseUrl: 'https://github.com/OpenFairyGUI/FairyGUI-Maker/edit/main/website/',
      },
      head: [
        {
          tag: 'meta',
          attrs: { name: 'color-scheme', content: 'dark light' },
        },
        {
          tag: 'meta',
          attrs: { property: 'og:site_name', content: 'FairyGUI Maker' },
        },
        {
          tag: 'meta',
          attrs: { property: 'og:type', content: 'website' },
        },
      ],
      customCss: ['./src/styles/custom.css'],
      sidebar: [
        {
          label: '开始使用',
          translations: { en: 'Get Started' },
          items: [
            {
              label: '下载与安装',
              translations: { en: 'Download & Install' },
              slug: 'download',
            },
            {
              label: '官方示例工程（7 屏）',
              translations: { en: 'Official Demo (7 Screens)' },
              slug: 'showcase',
            },
            {
              label: '快速开始',
              translations: { en: 'Quick Start' },
              slug: 'guides/getting-started',
            },
          ],
        },
        {
          label: '桌面端 Studio',
          translations: { en: 'Desktop Studio' },
          items: [
            {
              label: '三栏工作台与多画板',
              translations: { en: 'Studio & Multi-Artboard' },
              slug: 'guides/desktop-studio',
            },
            {
              label: 'PSD / Figma Design Hand-off',
              translations: { en: 'PSD / Figma Design Hand-off' },
              slug: 'guides/design-handoff',
            },
            {
              label: 'AI UI 素材生成',
              translations: { en: 'AI UI Asset Generation' },
              slug: 'guides/asset-generation',
            },
          ],
        },
        {
          label: 'Agent 与 MCP',
          translations: { en: 'Agents & MCP' },
          items: [
            {
              label: '外部 MCP 客户端与 Skill',
              translations: { en: 'External MCP & Skills' },
              slug: 'guides/mcp-and-agents',
            },
          ],
        },
        {
          label: '参考与生态',
          translations: { en: 'Reference & Ecosystem' },
          items: [
            {
              label: '架构与安全边界',
              translations: { en: 'Architecture & Security' },
              slug: 'reference/architecture',
            },
            {
              label: 'OpenFairyGUI 内核文档',
              translations: { en: 'OpenFairyGUI Core Docs' },
              link: 'https://fairygui.dev/',
              attrs: { target: '_blank', rel: 'noopener noreferrer' },
            },
            {
              label: 'FairyGUI Editor Online',
              translations: { en: 'FairyGUI Editor Online' },
              link: 'https://editor.fairygui.dev/',
              attrs: { target: '_blank', rel: 'noopener noreferrer' },
            },
          ],
        },
      ],
    }),
  ],
});
