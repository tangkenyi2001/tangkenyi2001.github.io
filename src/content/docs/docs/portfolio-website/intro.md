---
title: "From Docusaurus to Astro"
sidebar:
  order: 1
---
## Where it started

I first used Docusaurus at my first internship at SAP, where I was tasked with migrating the team's documentation for our Gen AI Platform SDK from MkDocs to Docusaurus. I liked its clean, minimal default theme so much that I built the first version of this website with it. It let me focus on writing instead of having to center a `<div>`.

## Why Astro

This site now runs on [Astro](https://astro.build) with its [Starlight](https://starlight.astro.build) documentation theme. What I like about this setup:

1. Pages are static HTML by default, and JavaScript is loaded only for the parts that need it.
2. Starlight comes with a sidebar, search and dark mode, so I still don't have to build them myself.
3. I can keep writing in Markdown and MDX.
4. React components still work, so my [ThreeJS scene](/docs/portfolio-website/threejs) came along as an interactive "island".

## Hosting

The site is hosted for free on GitHub Pages. Every push to `main` builds and deploys it with GitHub Actions.

:::note
You can create your own portfolio website with GitHub Pages and Astro for free.
:::
