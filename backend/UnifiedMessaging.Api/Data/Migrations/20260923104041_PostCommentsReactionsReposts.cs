using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace UnifiedMessaging.Api.Data.Migrations
{
    /// <inheritdoc />
    public partial class PostCommentsReactionsReposts : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "Comments",
                columns: table => new
                {
                    Id = table.Column<Guid>(type: "uuid", nullable: false),
                    AccountId = table.Column<Guid>(type: "uuid", nullable: false),
                    Provider = table.Column<string>(type: "text", nullable: false),
                    PostUrn = table.Column<string>(type: "text", nullable: false),
                    ProviderCommentId = table.Column<string>(type: "text", nullable: false),
                    Text = table.Column<string>(type: "text", nullable: true),
                    AuthorName = table.Column<string>(type: "text", nullable: true),
                    AuthorUrn = table.Column<string>(type: "text", nullable: true),
                    OccurredAt = table.Column<DateTime>(type: "timestamp with time zone", nullable: false),
                    RawJson = table.Column<string>(type: "text", nullable: true)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_Comments", x => x.Id);
                    table.ForeignKey(
                        name: "FK_Comments_Accounts_AccountId",
                        column: x => x.AccountId,
                        principalTable: "Accounts",
                        principalColumn: "Id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateTable(
                name: "PostReactions",
                columns: table => new
                {
                    Id = table.Column<Guid>(type: "uuid", nullable: false),
                    AccountId = table.Column<Guid>(type: "uuid", nullable: false),
                    Provider = table.Column<string>(type: "text", nullable: false),
                    PostUrn = table.Column<string>(type: "text", nullable: false),
                    ReactorProfileUrn = table.Column<string>(type: "text", nullable: false),
                    ReactionTypeCode = table.Column<int>(type: "integer", nullable: false),
                    DetectedAt = table.Column<DateTime>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_PostReactions", x => x.Id);
                    table.ForeignKey(
                        name: "FK_PostReactions_Accounts_AccountId",
                        column: x => x.AccountId,
                        principalTable: "Accounts",
                        principalColumn: "Id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateTable(
                name: "PostReposts",
                columns: table => new
                {
                    Id = table.Column<Guid>(type: "uuid", nullable: false),
                    AccountId = table.Column<Guid>(type: "uuid", nullable: false),
                    Provider = table.Column<string>(type: "text", nullable: false),
                    PostUrn = table.Column<string>(type: "text", nullable: false),
                    ReposterProfileUrn = table.Column<string>(type: "text", nullable: false),
                    ReposterName = table.Column<string>(type: "text", nullable: true),
                    QuoteText = table.Column<string>(type: "text", nullable: true),
                    DetectedAt = table.Column<DateTime>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_PostReposts", x => x.Id);
                    table.ForeignKey(
                        name: "FK_PostReposts_Accounts_AccountId",
                        column: x => x.AccountId,
                        principalTable: "Accounts",
                        principalColumn: "Id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateIndex(
                name: "IX_Comments_AccountId_PostUrn",
                table: "Comments",
                columns: new[] { "AccountId", "PostUrn" });

            migrationBuilder.CreateIndex(
                name: "IX_Comments_AccountId_ProviderCommentId",
                table: "Comments",
                columns: new[] { "AccountId", "ProviderCommentId" },
                unique: true);

            migrationBuilder.CreateIndex(
                name: "IX_PostReactions_AccountId_PostUrn_ReactorProfileUrn",
                table: "PostReactions",
                columns: new[] { "AccountId", "PostUrn", "ReactorProfileUrn" },
                unique: true);

            migrationBuilder.CreateIndex(
                name: "IX_PostReposts_AccountId_PostUrn_ReposterProfileUrn",
                table: "PostReposts",
                columns: new[] { "AccountId", "PostUrn", "ReposterProfileUrn" },
                unique: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "Comments");

            migrationBuilder.DropTable(
                name: "PostReactions");

            migrationBuilder.DropTable(
                name: "PostReposts");
        }
    }
}
