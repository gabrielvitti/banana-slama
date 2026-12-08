# Banana Slama online server

A small Node server (no packages) that does two things:

- serves the game page at `/`, so friends can play in a browser;
- runs rooms with 4-letter codes. The player who hosts runs the match in their own game; the server only passes messages between the host and up to 3 friends.

## Try it on your computer

```bash
cd server
npm run sync      # copies ../index.html into public/
npm start         # http://localhost:8080
```

Open the address in two browser windows: one picks **Play online → Host a game**, the other types the code and picks **Join**.

## Put it online for free (Render)

1. Make a free GitHub account and a new empty repository, then upload this whole folder to it (the `render.yaml` file must be at the top). Run `npm run sync` first so `server/public/index.html` is the latest game.
2. Make a free account at render.com and choose **New → Blueprint**. Pick your repository. Render reads `render.yaml` and creates a web service called `banana-slama`.
3. When it says **Live**, copy its address, for example `https://banana-slama.onrender.com`.
4. Friends can play straight from that address in a browser. In the Mac or Windows app, open **Play online → Server address** and paste the address once; it is remembered.

The free plan sleeps after 15 minutes without players, so the first connection can take up to a minute to wake it.

After changing the game: run `npm run sync`, upload the files to GitHub again, and Render redeploys on its own.
