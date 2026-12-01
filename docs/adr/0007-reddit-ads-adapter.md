---
title: '0007: Reddit Ads: the adapter is a stub until it can be verified'
---

# 0007. Reddit Ads: the adapter is a stub until it can be verified

## Status

Open: contributions welcome.

## Context

The ads desk (variants, experiments, the monthly budget rule, hourly sync and
pausing) is implemented against an `AdPlatform` port and tested against
`FakeAdPlatform`. The Reddit Ads API itself has not been verified against its
current reference.

## Decision

`RedditAdsAdapter` refuses every call with `not_configured` until it is
implemented and tested against the live API. Nothing can create a campaign or
spend money through it by accident.

## What the adapter needs

| Port method      | Needed from the API                                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------------------------- |
| `createCampaign` | Create what one ad needs (campaign, ad group, ad, creative and image upload) with the daily budget, dates, subreddit and country targeting and landing URL; return the campaign ID |
| `pauseCampaign`  | Set that campaign to paused                                                                                         |
| `getDailyStats`  | Spend, impressions and clicks per day for that campaign between two dates                                           |

Credentials, in `.env` and the publisher only: `REDDIT_ADS_CLIENT_ID`,
`REDDIT_ADS_CLIENT_SECRET`, `REDDIT_ADS_REFRESH_TOKEN`. The account ID is
`account_id` in `ads.yaml`. A pull request should include a `*.live.test.ts`
that runs the three methods against a real account with a small budget.
