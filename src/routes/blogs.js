const express = require("express");
const validateRequest = require("../middleware/validateRequest");
const {
    listPublishedBlogs, listBlogCategories, listBlogTags, getPublishedBlog,
    listAdminBlogs, getAdminBlog, createBlog, updateBlog, publishBlog, deleteBlog
} = require("../controllers/blogController");
const { authMiddleware, adminMiddleware } = require("../middleware/auth");

const router = express.Router();
router.get("/", validateRequest({ query: {
    page: { type: "integer", min: 1, max: 10000 },
    size: { type: "integer", min: 1, max: 50 },
    category: { type: "string", maxLength: 120 },
    tag: { type: "string", maxLength: 80 },
    featured: { type: "string", pattern: /^(true|false)$/ },
} }), listPublishedBlogs);
router.get("/categories", listBlogCategories);
router.get("/tags", listBlogTags);
router.get("/admin", authMiddleware, adminMiddleware, validateRequest({ query: {
    page: { type: "integer", min: 1, max: 10000 },
    size: { type: "integer", min: 1, max: 50 },
    status: { type: "string", enum: ["DRAFT", "PUBLISHED", "SCHEDULED", "ARCHIVED"] },
    search: { type: "string", maxLength: 120 },
    category: { type: "string", maxLength: 120 },
    tag: { type: "string", maxLength: 80 },
    featured: { type: "string", pattern: /^(true|false)$/ },
} }), listAdminBlogs);
router.get("/admin/:id", authMiddleware, adminMiddleware, getAdminBlog);
router.post("/", authMiddleware, adminMiddleware, createBlog);
router.put("/:id", authMiddleware, adminMiddleware, updateBlog);
router.patch("/:id/publish", authMiddleware, adminMiddleware, publishBlog);
router.delete("/:id", authMiddleware, adminMiddleware, deleteBlog);
router.get("/:slug", getPublishedBlog);
module.exports = router;
