// const express = require("express");
// const router = express.Router();
// const projectController = require("../controllers/projectController");
// const authMiddleware = require("../middleware/auth.js"); // make sure path is correct

// // ✅ All routes now require authentication
// // Roles: manager and admin (employees can also see projects if you allow)
// router.post("/", authMiddleware(["manager", "admin"]), projectController.createProject);
// router.get("/", authMiddleware(["manager", "admin", "employee"]), projectController.getProjects);
// router.get("/:id", authMiddleware(["manager", "admin", "employee"]), projectController.getProjectById);
// router.put("/:id", authMiddleware(["manager", "admin"]), projectController.updateProject);
// router.delete("/:id", authMiddleware(["manager", "admin"]), projectController.deleteProject);

// module.exports = router;


const express = require("express");
const router = express.Router();
const projectController = require("../controllers/projectController");
const authMiddleware = require("../middleware/auth.js");
const multer = require("multer");

const bulkUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024
  },
  fileFilter: (req, file, cb) => {
    const allowedExtensions = [".xlsx", ".xls"];

    const extension = file.originalname
      .substring(file.originalname.lastIndexOf("."))
      .toLowerCase();

    if (!allowedExtensions.includes(extension)) {
      return cb(
        new Error("Only Excel files (.xlsx or .xls) are allowed")
      );
    }

    cb(null, true);
  }
});

// ✅ Enhanced CRUD routes with automation
router.post("/", authMiddleware(["head_lt","lt","alt","manager", "admin"]), projectController.createProject);
router.get("/", authMiddleware(["head_lt","lt","alt","manager", "admin", "employee", "read_only"]), projectController.getProjects);
router.get("/names", authMiddleware(["head_lt","lt","alt","manager", "admin", "employee", "read_only"]), projectController.getProjectNames);
router.get("/:id", authMiddleware(["head_lt","lt","alt","manager", "admin", "employee", "read_only"]), projectController.getProjectById);
router.put("/:id", authMiddleware(["head_lt","lt","alt","manager", "admin"]), projectController.updateProject);
router.delete("/:id", authMiddleware(["head_lt","lt","alt","manager", "admin"]), projectController.deleteProject);

// ✅ New enhanced routes
router.get("/analytics/overview", authMiddleware(["head_lt","lt","alt","manager", "admin", "read_only"]), projectController.getProjectAnalytics);
router.get("/bulk-upload/template",authMiddleware(["head_lt","lt","alt","manager", "admin", "read_only"]),projectController.downloadProjectBulkTemplate);
router.post("/bulk-upload/validate",authMiddleware(["head_lt","lt","alt","manager", "admin"]),
  bulkUpload.single("file"),
  projectController.validateBulkProjects
);

router.post("/bulk-upload/confirm",authMiddleware(["head_lt","lt","alt","manager", "admin"]),
    bulkUpload.single("file"),
  projectController.confirmBulkProjects
);

module.exports = router;