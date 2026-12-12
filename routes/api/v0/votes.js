// express router
import { Router } from "express";
const router = Router();

// schema import
import { Vote } from "../../../schema/Vote.js";

// helper imports
import mongoose from "mongoose";
import { rejectDuplicateParams, parsePagination } from "../../../helper/middleWare.js";
import { escapeRegex } from "../../../helper/escapeRegex.js";
import depositRouter from "../../../deposit/routes.js";
import { getDepositSettings } from "../../../deposit/settings.js";
import { withDepositFields } from "../../../deposit/voteDeposit.js";

/** Max length for vote title search (DoS guard before $regex). */
const MAX_SEARCH_LENGTH = 100;

// Deposit state, intents and their administration for one vote (deposit/routes.js).
router.use("/:voteId/deposit", depositRouter);

/**
 * @route GET /api/v0/votes/:voteId
 * @description Get a single vote by MongoDB ObjectId.
 * @access Public
 *
 * @param {string} voteId - MongoDB ObjectId of the vote cycle
 *
 * @returns {Object} 200 - Vote document
 * @returns {Object} 404 - Vote not found
 */
router.get("/:voteId", async (req, res, next) => {
  try {
    const { voteId } = req.params;

    // Not an ObjectId candidate: let the slug route handle it.
    if (!mongoose.Types.ObjectId.isValid(voteId) || voteId.length !== 24) {
      return next();
    }

    // Find vote by ID (exclude validationScript from response)
    const vote = await Vote.findById(voteId).select("-validationScript").lean();

    if (!vote) {
      return res.status(404).json({
        status: "error",
        message: "Vote not found",
      });
    }

    const filterOptions =
      vote.filterOptions ?? Vote.schema.path("filterOptions").options.default?.() ?? [];
    const searchOptions =
      vote.searchOptions ?? Vote.schema.path("searchOptions").options.default?.() ?? [];
    return res
      .status(200)
      .json({ ...withDepositFields(vote, getDepositSettings()), filterOptions, searchOptions });
  } catch (error) {
    console.error("Error fetching vote by ID:", error);
    return res.status(500).json({
      status: "error",
      message: "Internal server error",
    });
  }
});

/**
 * @route GET /api/v0/votes
 * @description Get votes with search and pagination. Supports searching by title (case-insensitive partial match) or _id (exact match), and filtering by slug (case-sensitive exact match).
 * @access Public
 *
 * @query {string} [search] - Search term to match against title (partial, case-insensitive) or _id (exact match)
 * @query {string} [slug] - Filter by slug (exact, case-sensitive match)
 * @query {number} [page=1] - Page number for pagination (default: 1)
 * @query {number} [limit=10] - Number of results per page (default: 10, max: 100)
 *
 * @returns {Object} 200 - Response object containing:
 *   - data: Array of vote documents
 *   - meta: Object containing:
 *     - page: Current page number
 *     - limit: Number of items per page
 *     - total: Total number of votes matching the search
 *     - totalPages: Total number of pages
 *     - hasNextPage: Boolean indicating if there's a next page
 *     - hasPreviousPage: Boolean indicating if there's a previous page
 * @returns {Object} 400 - Error if pagination parameters are invalid or search exceeds max length
 * @returns {Object} 404 - No votes found when search or slug parameters are provided
 */
router.get("/", rejectDuplicateParams("search", "slug"), parsePagination, async (req, res) => {
  try {
    const { search, slug } = req.query;
    const { page, limit } = req.pagination;

    // Build search query
    let query = {};

    // Filter by slug (case-sensitive exact match)
    if (slug) {
      query.slug = slug.trim();
    }

    // Search by title or _id
    if (search) {
      const searchTerm = search.trim();

      if (searchTerm.length > MAX_SEARCH_LENGTH) {
        return res.status(400).json({
          status: "error",
          message: `Search term must be at most ${MAX_SEARCH_LENGTH} characters`,
        });
      }

      // Check if search term is a valid MongoDB ObjectId (24 hex characters)
      if (mongoose.Types.ObjectId.isValid(searchTerm) && searchTerm.length === 24) {
        // Search by _id (exact match)
        query._id = new mongoose.Types.ObjectId(searchTerm);
      } else if (searchTerm) {
        // Search by title (case-insensitive partial match); escape metacharacters
        query.title = { $regex: escapeRegex(searchTerm), $options: "i" };
      }
    }

    // Calculate skip value for pagination
    const skip = (page - 1) * limit;

    // Execute query with pagination. Exclude internal/private vote fields.
    const [votesRaw, totalItems] = await Promise.all([
      Vote.find(query)
        .select("-validationScript -excludeScript -listProjectionScript -admins")
        .sort({ createdAt: -1 }) // Sort by newest first
        .skip(skip)
        .limit(limit)
        .lean(), // Use lean() for better performance
      Vote.countDocuments(query), // Get total count for pagination
    ]);
    const votes = votesRaw;

    // Return 404 if search or slug parameters were provided but no matches found
    if ((search || slug) && totalItems === 0) {
      return res.status(404).json({
        status: "error",
        message: "No votes found matching the provided criteria",
      });
    }

    const defaultFilterOptions = Vote.schema.path("filterOptions").options.default?.() ?? [];
    const defaultSearchOptions = Vote.schema.path("searchOptions").options.default?.() ?? [];
    const depositSettings = getDepositSettings();
    const votesWithOptions = votes.map((v) => ({
      ...withDepositFields(v, depositSettings),
      filterOptions: v.filterOptions ?? defaultFilterOptions,
      searchOptions: v.searchOptions ?? defaultSearchOptions,
    }));

    // Calculate pagination metadata
    const totalPages = Math.ceil(totalItems / limit);
    const hasNextPage = page < totalPages;
    const hasPreviousPage = page > 1;

    return res.status(200).json({
      data: votesWithOptions,
      meta: {
        page: page,
        limit: limit,
        total: totalItems,
        totalPages,
        hasNextPage,
        hasPreviousPage,
      },
    });
  } catch (error) {
    console.error("Error fetching votes:", error);
    return res.status(500).json({
      status: "error",
      message: "Internal server error",
    });
  }
});

/**
 * @route GET /api/v0/votes/:slug
 * @description Get a single vote by slug.
 * @access Public
 * @note This route is a fallback for non-ObjectId single-segment paths.
 *       If :voteId receives a non-ObjectId value, it calls next() and falls through to this route.
 *
 * @param {string} slug - The slug of the vote to retrieve
 *
 * @returns {Object} 200 - Vote document
 * @returns {Object} 404 - Vote not found
 */
router.get("/:slug", async (req, res) => {
  try {
    const { slug } = req.params;

    // Find vote by slug
    const vote = await Vote.findOne({ slug }).select("-validationScript").lean();

    if (!vote) {
      return res.status(404).json({
        status: "error",
        message: "Vote not found",
      });
    }

    const filterOptions =
      vote.filterOptions ?? Vote.schema.path("filterOptions").options.default?.() ?? [];
    const searchOptions =
      vote.searchOptions ?? Vote.schema.path("searchOptions").options.default?.() ?? [];
    return res
      .status(200)
      .json({ ...withDepositFields(vote, getDepositSettings()), filterOptions, searchOptions });
  } catch (error) {
    console.error("Error fetching vote by slug:", error);
    return res.status(500).json({
      status: "error",
      message: "Internal server error",
    });
  }
});

export default router;
